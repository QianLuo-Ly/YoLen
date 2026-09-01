import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPackageWithOptions, extractFile } from '@electron/asar';
import { c as tarCreate } from 'tar';
import {
  assertSafeRelPath,
  buildApplyPlan,
  buildApplyScriptContent,
  extractDeltaPack,
  hashFileSha512,
  parseDeltaFromManifest,
  probeWritable,
  rebuildAppAsar,
  toLocalPath,
  validateDeltaManifest,
  type DeltaManifest
} from './delta';

const sha512Of = (buf: Buffer): string => createHash('sha512').update(buf).digest('base64');

/** 构造最小合法 manifest（files 路径可后续替换） */
function makeManifest(overrides: Partial<DeltaManifest> = {}): DeltaManifest {
  return {
    format: 1,
    from: '1.0.0',
    to: '1.0.1',
    unpacked: [],
    files: [{ path: 'out/main/index.js', sha512: sha512Of(Buffer.from('new-content')), size: 11 }],
    removed: [],
    ...overrides
  };
}

describe('assertSafeRelPath / toLocalPath', () => {
  it('接受正常相对路径', () => {
    expect(assertSafeRelPath('out/main/index.js')).toBe('out/main/index.js');
    expect(assertSafeRelPath('root/icon.png')).toBe('root/icon.png');
  });
  it('拒绝绝对路径 / 盘符 / 反斜杠 / 越界', () => {
    expect(() => assertSafeRelPath('/etc/passwd')).toThrow();
    expect(() => assertSafeRelPath('C:/windows/system32')).toThrow();
    expect(() => assertSafeRelPath('..\\evil')).toThrow();
    expect(() => assertSafeRelPath('a/../../b')).toThrow();
    expect(() => assertSafeRelPath('')).toThrow();
    expect(() => assertSafeRelPath('a//b')).toThrow();
  });
  it('toLocalPath 转换为平台分隔符', () => {
    expect(toLocalPath('out/main/index.js')).toBe(join('out', 'main', 'index.js'));
    expect(toLocalPath('x')).toBe('x');
  });
});

describe('validateDeltaManifest', () => {
  it('接受合法清单', () => {
    const m = makeManifest();
    expect(validateDeltaManifest(m, '1.0.0', '1.0.1')).toEqual(m);
  });
  it('拒绝 from/to 不匹配', () => {
    expect(() => validateDeltaManifest(makeManifest(), '1.0.0', '1.0.2')).toThrow(/目标版本不匹配/);
    expect(() => validateDeltaManifest(makeManifest(), '0.9.0', '1.0.1')).toThrow(/基准版本不匹配/);
  });
  it('拒绝非法 sha512 / size', () => {
    expect(() =>
      validateDeltaManifest(
        makeManifest({ files: [{ path: 'a.js', sha512: 'short', size: 1 }] }),
        '1.0.0',
        '1.0.1'
      )
    ).toThrow(/sha512/);
    expect(() =>
      validateDeltaManifest(
        makeManifest({ files: [{ path: 'a.js', sha512: sha512Of(Buffer.from('x')), size: -1 }] }),
        '1.0.0',
        '1.0.1'
      )
    ).toThrow(/size/);
  });
  it('拒绝路径穿越的增量文件', () => {
    const bad = makeManifest({
      files: [{ path: '../evil.js', sha512: sha512Of(Buffer.from('x')), size: 1 }]
    });
    expect(() => validateDeltaManifest(bad, '1.0.0', '1.0.1')).toThrow(/不合法/);
  });
  it('拒绝同一路径既变化又删除', () => {
    const m = makeManifest({ removed: ['out/main/index.js'] });
    expect(() => validateDeltaManifest(m, '1.0.0', '1.0.1')).toThrow(/既变化又删除/);
  });
});

describe('parseDeltaFromManifest', () => {
  it('接受合法 delta 字段', () => {
    const info = parseDeltaFromManifest({
      from: '1.0.0',
      url: 'https://gitee.com/x/y.tar.gz',
      sha512: 'x'.repeat(64),
      size: 1234
    });
    expect(info).toEqual({
      from: '1.0.0',
      url: 'https://gitee.com/x/y.tar.gz',
      sha512: 'x'.repeat(64),
      size: 1234
    });
  });
  it('拒绝非 http(s) url / 缺字段', () => {
    expect(
      parseDeltaFromManifest({ from: '1.0.0', url: 'file:///x', sha512: 'y'.repeat(64), size: 1 })
    ).toBeNull();
    expect(parseDeltaFromManifest({ from: '1.0.0', sha512: 'y'.repeat(64), size: 1 })).toBeNull();
    expect(parseDeltaFromManifest(null)).toBeNull();
  });
});

describe('hashFileSha512', () => {
  it('计算文件 sha512（base64）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yolen-test-'));
    try {
      const p = join(dir, 'f.txt');
      writeFileSync(p, 'hello');
      expect(await hashFileSha512(p)).toBe(sha512Of(Buffer.from('hello')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('extractDeltaPack', () => {
  it('解包并校验 manifest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yolen-delta-'));
    const staging = join(dir, 'staging');
    try {
      const work = join(dir, 'pack');
      mkdirSync(join(work, 'files', 'out', 'main'), { recursive: true });
      writeFileSync(join(work, 'manifest.json'), JSON.stringify(makeManifest()));
      writeFileSync(join(work, 'files', 'out', 'main', 'index.js'), 'new-content');
      const pack = join(dir, 'delta.tar.gz');
      await tarCreate({ gzip: true, file: pack, cwd: work }, ['manifest.json', 'files']);

      const manifest = await extractDeltaPack(pack, staging, '1.0.0', '1.0.1');
      expect(manifest.to).toBe('1.0.1');
      expect(existsSync(join(staging, 'files', 'out', 'main', 'index.js'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('manifest 含穿越路径时拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yolen-delta-bad-'));
    try {
      const work = join(dir, 'pack');
      mkdirSync(work, { recursive: true });
      const badManifest = makeManifest({
        files: [{ path: '../evil.js', sha512: sha512Of(Buffer.from('x')), size: 1 }]
      });
      writeFileSync(join(work, 'manifest.json'), JSON.stringify(badManifest));
      const badPack = join(dir, 'bad.tar.gz');
      await tarCreate({ gzip: true, file: badPack, cwd: work }, ['manifest.json']);
      await expect(extractDeltaPack(badPack, join(dir, 'staging2'), '1.0.0', '1.0.1')).rejects.toThrow(
        /不合法/
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('rebuildAppAsar（端到端：旧 asar + 变化条目 → 新 asar）', () => {
  it('重建结果包含变化条目、保留未变条目、版本号正确', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yolen-rebuild-'));
    try {
      // 1) 构造“旧版本”内容并打包为旧 asar（含一个 unpacked 原生目录 + package.json v1.0.0）
      const oldContent = join(dir, 'old');
      mkdirSync(join(oldContent, 'out', 'main'), { recursive: true });
      mkdirSync(join(oldContent, 'node_modules', 'native'), { recursive: true });
      writeFileSync(join(oldContent, 'package.json'), JSON.stringify({ version: '1.0.0' }));
      writeFileSync(join(oldContent, 'out', 'main', 'index.js'), 'old-main');
      writeFileSync(join(oldContent, 'node_modules', 'native', 'addon.node'), Buffer.from([1, 2, 3]));
      const oldAsar = join(dir, 'app.asar');
      await createPackageWithOptions(oldContent, oldAsar, { unpack: 'node_modules/native/**' });

      // 2) 构造增量包暂存布局（staging/files/ 下为变化条目）
      const staging = join(dir, 'staging');
      const changedContent = Buffer.from('new-main-code');
      const newPkg = Buffer.from('{"version":"1.0.1"}');
      mkdirSync(join(staging, 'files', 'out', 'main'), { recursive: true });
      writeFileSync(join(staging, 'files', 'out', 'main', 'index.js'), changedContent);
      writeFileSync(join(staging, 'files', 'package.json'), newPkg);
      const manifest = makeManifest({
        from: '1.0.0',
        to: '1.0.1',
        unpacked: ['node_modules/native/addon.node'],
        files: [
          {
            path: 'out/main/index.js',
            sha512: sha512Of(changedContent),
            size: changedContent.length
          },
          { path: 'package.json', sha512: sha512Of(newPkg), size: newPkg.length }
        ]
      });

      const rebuilt = await rebuildAppAsar(oldAsar, staging, manifest);
      expect(existsSync(rebuilt.asarPath)).toBe(true);

      // 3) 校验：package.json 版本已更新、变化条目内容正确、未变条目保留、unpacked 目录存在
      const pkg = JSON.parse(extractFile(rebuilt.asarPath, 'package.json').toString('utf-8'));
      expect(pkg.version).toBe('1.0.1');
      expect(extractFile(rebuilt.asarPath, join('out', 'main', 'index.js')).toString()).toBe(
        'new-main-code'
      );
      expect(extractFile(rebuilt.asarPath, join('node_modules', 'native', 'addon.node'))).toEqual(
        Buffer.from([1, 2, 3])
      );
      expect(existsSync(`${rebuilt.asarPath}.unpacked`)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('release 侧契约：listPackage 行格式 + 路径归一化', () => {
  it('electron-builder 式打包（createPackageFromStreams 显式标记）产出的 asar 可用 release.mjs 行解析读取', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yolen-relcontract-'));
    try {
      // 与 electron-builder 一致：显式 unpacked 标记打包（不用 glob——Windows 上 glob 失效）
      const { createPackageFromStreams, listPackage } = await import('@electron/asar');
      const { Readable } = await import('node:stream');
      const asarPath = join(dir, 'app.asar');
      const pkg = Buffer.from('{"version":"1.0.0"}');
      const main = Buffer.from('x');
      const node = Buffer.from([1]);
      const streams = [
        {
          path: 'package.json',
          type: 'file' as const,
          unpacked: false,
          stat: { mode: 0o644, size: pkg.length },
          streamGenerator: () => Readable.from([pkg])
        },
        {
          path: 'out/main/index.js',
          type: 'file' as const,
          unpacked: false,
          stat: { mode: 0o644, size: main.length },
          streamGenerator: () => Readable.from([main])
        },
        {
          path: 'node_modules/native/a.node',
          type: 'file' as const,
          unpacked: true,
          stat: { mode: 0o755, size: node.length },
          streamGenerator: () => Readable.from([node])
        }
      ];
      await createPackageFromStreams(asarPath, streams);

      // release.mjs 的解析逻辑（行格式假设）
      const lines = listPackage(asarPath, { isPack: true });
      expect(lines.length).toBeGreaterThan(0);
      const parsed = lines.map((line) => {
        const m = /^(pack|unpack)\s*:\s*(.+)$/.exec(line);
        expect(m).not.toBeNull();
        return { state: m![1], rel: (m![2] as string).replace(/\\/g, '/').replace(/^\/+/, '') };
      });
      // unpacked 标记可被识别
      expect(parsed.find((p) => p.rel === 'node_modules/native/a.node')?.state).toBe('unpack');
      expect(parsed.find((p) => p.rel === 'out/main/index.js')?.state).toBe('pack');
      // 归一化后的路径全部通过客户端路径校验
      for (const p of parsed) {
        expect(() => assertSafeRelPath(p.rel)).not.toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('buildApplyPlan / probeWritable / 引导脚本', () => {
  it('生成 app.asar / unpacked / 根文件的替换计划', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yolen-plan-'));
    try {
      const resources = join(dir, 'resources');
      mkdirSync(resources, { recursive: true });
      const staging = join(dir, 'staging');
      mkdirSync(join(staging, 'files', 'root'), { recursive: true });
      const rootBuf = Buffer.from('new-icon');
      writeFileSync(join(staging, 'files', 'root', 'icon.png'), rootBuf);
      const asarPath = join(staging, 'app.asar.new');
      writeFileSync(asarPath, Buffer.from('fake-asar'));
      const unpackedPath = join(staging, 'app.asar.new.unpacked');
      mkdirSync(unpackedPath, { recursive: true });

      const manifest = makeManifest({
        files: [
          { path: 'out/main/index.js', sha512: sha512Of(Buffer.from('x')), size: 1 },
          { path: 'root/icon.png', sha512: sha512Of(rootBuf), size: rootBuf.length }
        ]
      });
      const ops = await buildApplyPlan(resources, staging, manifest, { asarPath, unpackedPath });
      expect(ops).toHaveLength(3); // unpacked 目录 + app.asar + root 文件
      expect(ops[0].target).toBe(join(resources, 'app.asar.unpacked'));
      expect(ops[1].target).toBe(join(resources, 'app.asar'));
      expect(ops[2].target).toBe(join(resources, 'icon.png'));
      for (const op of ops) expect(op.target.startsWith(resources)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('probeWritable 对可写目录返回 true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yolen-probe-'));
    try {
      expect(await probeWritable(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('引导脚本包含替换/回滚/重启关键逻辑', () => {
    const script = buildApplyScriptContent();
    expect(script).toContain('Get-FileHash');
    expect(script).toContain('yolen.bak');
    expect(script).toContain('Start-Process');
    expect(script).toContain('rollback');
  });
});
