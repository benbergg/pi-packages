import fs from 'node:fs';
import { PI_EVENTS } from '../pi-protocol/index.ts';
import { registerControlServer } from './src/control-server.ts';
import { registerTeam } from './src/team.ts';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { renderTabConfig, validateTabConfig, type TabConfig } from './src/tabconfig.ts';
import { parseWorktrees } from './src/worktrees.ts';
import { buildReopenConfig, buildRepoConfig, buildWorktreeConfig, repoFileName, WORKTREE_FILE } from './src/templates.ts';
import { listManagedTabConfigs, removeManagedTabConfig, resolveReopenFile, tabConfigsDir, writeTabConfig } from './src/install.ts';

const USAGE = '用法：/warp-tab [repo [目录]|worktree|reopen|list|remove <文件名或 name>] [--force]';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveDir(cwd: string, target: string): string {
  if (target === '~') return os.homedir();
  if (target.startsWith('~/')) return path.join(os.homedir(), target.slice(2));
  return path.resolve(cwd, target);
}

function install(ctx: ExtensionCommandContext, fileName: string, config: TabConfig, force: boolean): void {
  const errors = validateTabConfig(config);
  if (errors.length > 0) {
    ctx.ui.notify(`tab config 校验失败：\n${errors.join('\n')}`, 'error');
    return;
  }
  const result = writeTabConfig({ dir: tabConfigsDir(os.homedir()), fileName, content: renderTabConfig(config), force });
  if (result.status === 'rejected') {
    ctx.ui.notify(`${result.path} 已存在且不是 pi 生成的配置，未覆盖。加 --force 可先备份为 .bak 再覆盖。`, 'error');
    return;
  }
  const backup = result.status === 'overwritten' && result.backup ? `\n原文件已备份为 ${result.backup}` : '';
  ctx.ui.notify(`已写入 ${result.path}${backup}\n在 Warp 的 + 菜单选择 「${config.name}」`, 'info');
}

async function reopen(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  if (!ctx.hasUI) return ctx.ui.notify('请选择交互模式运行 /warp-tab reopen。', 'error');
  const result = await pi.exec('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: ctx.cwd });
  if (result.code !== 0) return ctx.ui.notify(`读取 Git 工作树失败：${result.stderr.trim()}`, 'error');
  const { repoName, worktrees } = parseWorktrees(result.stdout);
  if (!worktrees.length) return ctx.ui.notify('当前仓库没有可重开的附加工作树。', 'info');
  const options = worktrees.map(tree => `${tree.branch} — ${tree.directory}`);
  const selected = await ctx.ui.select('选择要在 Warp 中重开的工作树', options);
  if (selected === undefined) return;
  const config = buildReopenConfig(repoName, worktrees[options.indexOf(selected)]);
  const dir = tabConfigsDir(os.homedir());
  const { file, reused } = resolveReopenFile(dir, config.name);
  if (reused) {
    ctx.ui.notify(`已复用 ${path.join(dir, file)}\n在 Warp 的 + 菜单选择 「${config.name}」`, 'info');
  } else {
    install(ctx, file, config, false);
  }
}

export default function register(pi: ExtensionAPI) {
  const teamHooks = registerTeam(pi);
  pi.events?.on?.(PI_EVENTS.TEAM_CONTROL, slot => Object.assign(slot as object, { hooks: teamHooks }));
  registerControlServer(pi, teamHooks); // Legacy /warp-ctl sessions keep their original protocol.
  pi.registerCommand('warp-tab', {
    description: '生成 Warp 仓库入口、新建工作树模板或重开已有工作树（reopen）',
    getArgumentCompletions: prefix => {
      const items = ['repo', 'worktree', 'reopen', 'list', 'remove']
        .filter(sub => sub.startsWith(prefix.trim()))
        .map(value => ({ value, label: value }));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const force = tokens.includes('--force');
      const [sub = 'repo', ...rest] = tokens.filter(token => token !== '--force');
      const target = rest.join(' ');
      try {
        if (sub === 'repo') {
          const dir = target ? resolveDir(ctx.cwd, target) : ctx.cwd;
          if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
            ctx.ui.notify(`目录不存在：${dir}`, 'error');
            return;
          }
          const result = await pi.exec('git', ['rev-parse', '--show-toplevel'], { cwd: dir });
          if (result.code !== 0) {
            ctx.ui.notify(`${dir} 不是 git 仓库，未写入 tab config。\n${result.stderr.trim()}`, 'error');
            return;
          }
          const repoRoot = result.stdout.trim();
          const repoName = path.basename(repoRoot);
          install(ctx, repoFileName(repoName), buildRepoConfig(repoRoot, repoName), force);
          return;
        }
        if (sub === 'reopen') {
          if (force || target) return ctx.ui.notify('用法：/warp-tab reopen（不接受参数或 --force）', 'error');
          await reopen(pi, ctx);
          return;
        }
        if (sub === 'worktree') {
          install(ctx, WORKTREE_FILE, buildWorktreeConfig(), force);
          return;
        }
        if (sub === 'list') {
          const entries = listManagedTabConfigs(tabConfigsDir(os.homedir()));
          ctx.ui.notify(entries.length > 0 ? entries.map(entry => `${entry.file}\t${entry.name}`).join('\n') : '没有 pi 生成的 tab config。', 'info');
          return;
        }
        if (sub === 'remove') {
          if (!target) {
            ctx.ui.notify(USAGE, 'error');
            return;
          }
          const removal = removeManagedTabConfig(tabConfigsDir(os.homedir()), target);
          if (removal.status === 'removed') ctx.ui.notify(`已删除 ${removal.path}`, 'info');
          else if (removal.status === 'not-found') ctx.ui.notify(`未找到 tab config：${target}`, 'error');
          else ctx.ui.notify(`${removal.path} 不是 pi 生成的配置，未删除。`, 'error');
          return;
        }
        ctx.ui.notify(USAGE, 'error');
      } catch (error) {
        ctx.ui.notify(errorMessage(error), 'error');
      }
    },
  });
}
