// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbConnectionConfig } from '@shared/types';
import { STORE_ALLOWED_KEYS } from '@shared/types';
import {
  CONFIG_SLICES,
  SLICE_BY_KEY,
  applyImport,
  createExportPlan,
  summarizeImport
} from './registry';
import { yolenProvider, type ImportPlan } from './providers';
import { loadConnections, saveConnection } from '@/features/database/store';
import { STORE_SYNCED_EVENT } from '@/utils/persist';

function dbConn(partial: Partial<DbConnectionConfig> & { id: string }): DbConnectionConfig {
  return {
    name: '连接',
    kind: 'mysql',
    host: 'localhost',
    port: 3306,
    user: 'root',
    password: '',
    databases: [],
    ...partial
  };
}

beforeEach(() => {
  localStorage.clear();
  // 各 store 有模块级内存缓存：清 localStorage 后需广播同步事件让其失效，否则用例间互相污染
  window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT));
});

afterEach(() => {
  localStorage.clear();
  window.dispatchEvent(new CustomEvent(STORE_SYNCED_EVENT));
});

describe('注册表（单一事实源）', () => {
  it('覆盖 STORE_ALLOWED_KEYS 中的每一个键', () => {
    for (const key of STORE_ALLOWED_KEYS) {
      expect(SLICE_BY_KEY.has(key), `缺少键 ${key} 的登记`).toBe(true);
    }
  });

  it('缓存 / 运行时 / 历史 / 旧版键标记为不可导出', () => {
    for (const key of [
      'db.treeCache',
      'db.sqlHistory',
      'ssh.knownHosts',
      'api.history',
      'api.env',
      'api.activeEnv',
      'sidebarWidth',
      'lastUpdateCheckAt'
    ]) {
      const slice = SLICE_BY_KEY.get(key);
      expect(slice, `缺少键 ${key} 的登记`).toBeDefined();
      expect(slice!.exportable, `${key} 不应导出`).toBe(false);
      // 不可导出项必须写明理由（便于评审逐条核对）
      expect(slice!.note, `${key} 缺少不导出理由`).toBeTruthy();
    }
  });

  it('导出的模块数不超过 max 上限且键均为已知键', () => {
    const { bundle } = createExportPlan(true, '1.7.4');
    expect(Object.keys(bundle.data).length).toBeLessThanOrEqual(2000);
    for (const key of Object.keys(bundle.data)) {
      expect(SLICE_BY_KEY.has(key)).toBe(true);
      expect(SLICE_BY_KEY.get(key)!.exportable).toBe(true);
    }
    expect(CONFIG_SLICES.length).toBeGreaterThan(0);
  });
});

describe('secret 门控（包含凭据开关）', () => {
  it('未勾选「包含凭据」时不导出任何 api.* 键，并记录被跳过的模块', () => {
    const { bundle, skippedSecretLabels } = createExportPlan(false, '1.7.4');
    expect(Object.keys(bundle.data).some((key) => key.startsWith('api.'))).toBe(false);
    expect(bundle.containsSecrets).toBeUndefined();
    expect(skippedSecretLabels).toContain('API 请求');
    expect(skippedSecretLabels).toContain('API 环境变量');
  });

  it('勾选后导出 api.* 且 containsSecrets 为 true', () => {
    const { bundle } = createExportPlan(true, '1.7.4');
    expect(bundle.containsSecrets).toBe(true);
    expect(bundle.data['api.requests']).toBeDefined();
    expect(bundle.data['api.environments']).toBeDefined();
  });
});

describe('导出 → yolen provider → 数据往返', () => {
  it('导出对象喂回 provider 得到相同数据', () => {
    saveConnection(
      dbConn({ id: 'db_rt', name: '往返库', password: 'enc:cipher', databases: ['db1'] })
    );
    const seed = loadConnections();

    const { bundle } = createExportPlan(true, '1.7.4');
    const plan = yolenProvider.parse(JSON.stringify(bundle));

    expect(plan.error).toBeUndefined();
    expect(plan.data['db.connections']).toEqual(seed);
  });
});

describe('applyImport（写回各模块 store，三种冲突策略）', () => {
  const incoming = (): DbConnectionConfig[] => [
    dbConn({ id: 'db_a', name: '新A', host: 'host-a' }),
    dbConn({ id: 'db_b', name: '新B', host: 'host-b' })
  ];

  function makePlan(): ImportPlan {
    return {
      format: 'yolen',
      label: 'YoLen 配置',
      data: { 'db.connections': incoming() },
      warnings: []
    };
  }

  it('skip：旧条目保留、新条目导入', () => {
    saveConnection(dbConn({ id: 'db_a', name: '旧A' }));
    const summary = summarizeImport(makePlan(), 'skip');
    expect(summary.imported['数据库连接']).toBe(1);
    expect(summary.skipped).toBe(1);

    applyImport(makePlan(), 'skip');
    const conns = loadConnections();
    expect(conns.find((c) => c.id === 'db_a')!.name).toBe('旧A');
    expect(conns.find((c) => c.id === 'db_b')!.name).toBe('新B');
  });

  it('overwrite：同 id 被替换', () => {
    saveConnection(dbConn({ id: 'db_a', name: '旧A' }));
    applyImport(makePlan(), 'overwrite');
    const conns = loadConnections();
    expect(conns.find((c) => c.id === 'db_a')!.name).toBe('新A');
    expect(conns).toHaveLength(2);
  });

  it('duplicate：冲突条目另存为新 id + 「（导入）」后缀，旧条目仍在', () => {
    saveConnection(dbConn({ id: 'db_a', name: '旧A' }));
    applyImport(makePlan(), 'duplicate');
    const conns = loadConnections();
    expect(conns.find((c) => c.id === 'db_a')!.name).toBe('旧A');
    const copy = conns.find((c) => c.name === '新A（导入）');
    expect(copy).toBeDefined();
    expect(copy!.id).not.toBe('db_a');
  });

  it('失败计划（error）返回 ok:false 且不写盘', () => {
    const plan: ImportPlan = {
      format: 'yolen',
      label: '',
      data: {},
      warnings: [],
      error: '坏文件'
    };
    const result = applyImport(plan, 'skip');
    expect(result.ok).toBe(false);
    expect(result.error).toBe('坏文件');
    expect(loadConnections()).toHaveLength(0);
  });

  it('未知键被忽略并给出警告', () => {
    const plan: ImportPlan = {
      format: 'yolen',
      label: '',
      data: { 'unknown.key': [1, 2, 3] },
      warnings: []
    };
    const result = applyImport(plan, 'skip');
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes('未识别'))).toBe(true);
  });
});

describe('导入字段级校验（脏数据不得落盘）', () => {
  it('缺 kind 的连接被跳过、计入 skipped，且给出可定位的告警', () => {
    const plan: ImportPlan = {
      format: 'yolen',
      label: '',
      // 手工编辑的文件最典型的坏法：只剩 id，其余字段全丢
      data: { 'db.connections': [{ id: 'db_bad' }, dbConn({ id: 'db_ok' })] },
      warnings: []
    };
    const result = applyImport(plan, 'skip');

    expect(result.imported['数据库连接']).toBe(1);
    expect(result.skipped).toBe(1);
    expect(
      result.warnings.some((w) => w.includes('1 条记录字段不合法') && w.includes('db_bad'))
    ).toBe(true);
    // 坏条目绝不能进 store：它会让侧栏在 dbKindMeta(undefined) 处崩掉
    expect(loadConnections().map((c) => c.id)).toEqual(['db_ok']);
  });

  it('完全非数组的值按 0 条处理，不抛异常', () => {
    const plan: ImportPlan = {
      format: 'yolen',
      label: '',
      data: { 'db.connections': { id: 'db_x' } },
      warnings: []
    };
    expect(() => applyImport(plan, 'skip')).not.toThrow();
    expect(loadConnections()).toHaveLength(0);
  });

  it('无 id 条目（ssh_config / Postman 产物）仍能导入并分配新 id', () => {
    const plan: ImportPlan = {
      format: 'ssh-config',
      label: '',
      data: {
        'ssh.connections': [
          {
            id: '',
            name: 'host-a',
            host: '10.0.0.1',
            port: 22,
            user: 'root',
            authType: 'password',
            password: '',
            privateKey: ''
          }
        ]
      },
      warnings: []
    };
    const result = applyImport(plan, 'skip');
    expect(result.imported['SSH 连接']).toBe(1);
  });

  it('settings 被写成数组时跳过并保留本机现值', () => {
    const plan: ImportPlan = {
      format: 'yolen',
      label: '',
      data: { settings: [1, 2, 3] },
      warnings: []
    };
    const result = applyImport(plan, 'overwrite');
    expect(result.skipped).toBe(1);
    expect(result.warnings.some((w) => w.includes('数据格式不合法'))).toBe(true);
  });

  it('dryRun 同样统计被拒条目（预览与实际结果一致）', () => {
    const plan: ImportPlan = {
      format: 'yolen',
      label: '',
      data: { 'db.connections': [{ id: 'db_bad' }, dbConn({ id: 'db_ok' })] },
      warnings: []
    };
    const preview = summarizeImport(plan, 'skip');
    expect(preview.imported['数据库连接']).toBe(1);
    expect(preview.skipped).toBe(1);
    expect(loadConnections()).toHaveLength(0);
  });
});
