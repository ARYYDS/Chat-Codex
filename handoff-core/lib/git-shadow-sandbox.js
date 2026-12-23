'use strict';

/**
 * Git Worktree 物理隔离影子沙盒管理器
 * 彻底杜绝在用户活跃工作区直接打补丁导致的 Dirty Tree 污染，并在清理时执行 git worktree prune + EPERM 退避重试
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function rmDirWithBackoffSync(targetDir) {
  const delays = [50, 100, 200, 500, 1000];
  for (let i = 0; i <= delays.length; i++) {
    if (!fs.existsSync(targetDir)) return true;
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      return true;
    } catch (err) {
      if (i === delays.length || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(err.code)) {
        return false;
      }
      sleepSync(delays[i]);
    }
  }
  return !fs.existsSync(targetDir);
}

function createShadowWorktree(repoRoot, sandboxBaseDir = null) {
  const root = path.resolve(repoRoot);
  const base = sandboxBaseDir ? path.resolve(sandboxBaseDir) : path.join(root, 'artifacts', 'sandboxes');
  fs.mkdirSync(base, { recursive: true });

  const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const shadowDir = path.join(base, `shadow-${id}`);
  const branchName = `shadow-adoption-${id}`;

  const res = spawnSync('git', ['worktree', 'add', '-b', branchName, shadowDir, 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
  });

  if (res.status !== 0) {
    throw new Error(`Failed to create git shadow worktree: ${res.stderr || res.stdout}`);
  }

  return {
    shadowDir,
    branchName,
    cleanup: () => removeShadowWorktree(root, shadowDir, branchName),
  };
}

function removeShadowWorktree(repoRoot, shadowDir, branchName) {
  const root = path.resolve(repoRoot);
  try {
    spawnSync('git', ['worktree', 'remove', '--force', shadowDir], {
      cwd: root,
      windowsHide: true,
      shell: false,
    });
  } catch {}

  if (fs.existsSync(shadowDir)) {
    rmDirWithBackoffSync(shadowDir);
  }

  try {
    spawnSync('git', ['worktree', 'prune'], {
      cwd: root,
      windowsHide: true,
      shell: false,
    });
  } catch {}

  try {
    spawnSync('git', ['branch', '-D', branchName], {
      cwd: root,
      windowsHide: true,
      shell: false,
    });
  } catch {}

  return !fs.existsSync(shadowDir);
}

module.exports = {
  createShadowWorktree,
  removeShadowWorktree,
  rmDirWithBackoffSync,
};
