import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkOrCreate, claimMarkerPath, readClaim, releaseClaim } from '../../src/core/dedup.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hboc-dedup-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function claimFile(name: string): string {
  return join(dir, name);
}

describe('core/dedup — claim-then-send 幂等原语（03 §2.2）', () => {
  it('首认领返回 true 且先写标记（含 key/时间戳/pid）', () => {
    const file = claimFile('daily-report');
    const claimed = checkOrCreate(file, '2026-12-29', { now: 1_700_000_000_000 });
    expect(claimed).toBe(true);
    const record = readClaim(file, '2026-12-29');
    expect(record).toEqual({
      key: '2026-12-29',
      claimedAt: 1_700_000_000_000,
      pid: process.pid,
    });
  });

  it('同 key 二次认领返回 false（同进程幂等）', () => {
    const file = claimFile('alert');
    expect(checkOrCreate(file, 'task-1')).toBe(true);
    expect(checkOrCreate(file, 'task-1')).toBe(false);
  });

  it('不同 key 各自独立认领', () => {
    const file = claimFile('notify');
    expect(checkOrCreate(file, 'task-a')).toBe(true);
    expect(checkOrCreate(file, 'task-b')).toBe(true);
  });

  it('已有外部标记 → false 且原内容不被覆盖（O_EXCL 语义）', () => {
    const file = claimFile('external');
    // 模拟另一代际/进程留下的标记（非本实现格式的内容）
    const marker = claimMarkerPath(file, 'legacy-key');
    writeFileSync(marker, 'written-by-other-generation\n', 'utf8');
    expect(checkOrCreate(file, 'legacy-key')).toBe(false);
    expect(readFileSync(marker, 'utf8')).toBe('written-by-other-generation\n');
    expect(readClaim(file, 'legacy-key')).toBeNull();
  });

  it('claimFile 所在目录不存在时自动创建', () => {
    const file = join(dir, 'nested', 'deep', 'sent');
    expect(checkOrCreate(file, 'k1')).toBe(true);
    expect(readClaim(file, 'k1')?.key).toBe('k1');
  });

  it('meta 附带写入标记', () => {
    const file = claimFile('meta-claim');
    checkOrCreate(file, 'k', { meta: { taskId: 'hboc_x', date: '2026-12-29' } });
    expect(readClaim(file, 'k')?.meta).toEqual({ taskId: 'hboc_x', date: '2026-12-29' });
  });

  it('releaseClaim 后可重新认领（重试/恢复用）', () => {
    const file = claimFile('retry');
    expect(checkOrCreate(file, 'k')).toBe(true);
    expect(releaseClaim(file, 'k')).toBe(true);
    expect(readClaim(file, 'k')).toBeNull();
    expect(checkOrCreate(file, 'k')).toBe(true);
  });

  it('releaseClaim 不存在标记返回 false', () => {
    expect(releaseClaim(claimFile('nothing'), 'k')).toBe(false);
  });

  it('标记路径哈希化：稳定、不含 key 原文、不产生路径穿越', () => {
    const file = claimFile('safety');
    const marker = claimMarkerPath(file, '../../evil key/with spaces');
    expect(marker.startsWith(file)).toBe(true);
    expect(marker).toContain('.claim');
    expect(marker).not.toContain('evil');
    expect(marker).not.toContain('..');
    expect(claimMarkerPath(file, 'k')).toBe(claimMarkerPath(file, 'k'));
    expect(claimMarkerPath(file, 'k')).not.toBe(claimMarkerPath(file, 'other'));
  });
});
