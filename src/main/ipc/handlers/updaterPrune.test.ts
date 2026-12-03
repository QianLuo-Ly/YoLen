import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pruneOldInstallers } from './updater';

/**
 * 旧安装包清理的回归护栏。
 *
 * 这段代码会真删文件，最容易出的事故是「匹配太宽把不该删的删了」：
 * updates 目录里除安装包外还可能有人手动放的东西，正则必须只认
 * `YoLen-<version>-setup.exe` 这一种命名。
 */

const dirs: string[] = [];

async function makeDir(files: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'yolen-prune-'));
  dirs.push(dir);
  for (const name of files) await writeFile(join(dir, name), 'x');
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('pruneOldInstallers', () => {
  it('只保留本次要装的版本，其余历史安装包删除', async () => {
    const names = [
      'YoLen-1.9.5-setup.exe',
      'YoLen-1.9.6-setup.exe',
      'YoLen-1.9.7-setup.exe',
      'YoLen-1.9.7-setup.exe.blockmap'
    ];
    const dir = await makeDir(names);
    await pruneOldInstallers(dir, join(dir, 'YoLen-1.9.7-setup.exe'));
    expect((await readdir(dir)).sort()).toEqual([
      'YoLen-1.9.7-setup.exe',
      'YoLen-1.9.7-setup.exe.blockmap'
    ]);
  });

  it('不碰非安装包命名的文件（用户手动放的东西不能被误删）', async () => {
    const dir = await makeDir(['notes.txt', 'YoLen-setup.exe', 'YoLen-1.9.7-setup.exe', 'a.exe']);
    await pruneOldInstallers(dir, join(dir, 'YoLen-1.9.7-setup.exe'));
    expect((await readdir(dir)).sort()).toEqual([
      'YoLen-1.9.7-setup.exe',
      'YoLen-setup.exe',
      'a.exe',
      'notes.txt'
    ]);
  });

  it('目录不存在时静默返回，不影响更新主流程', async () => {
    await expect(
      pruneOldInstallers(join(tmpdir(), 'yolen-not-exist-xyz'), '')
    ).resolves.toBeUndefined();
  });
});
