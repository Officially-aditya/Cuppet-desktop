import { lstatSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

// The bridge is project-local. Never authorize a different spelling of a
// target than the one Cuppet will operate on, including symlink aliases.
function projectPath(root, path) {
  if (!isAbsolute(root) || typeof path !== 'string' || !path || path !== path.trim() ||
      /^(?:~(?:[\\/]|$)|file:)/i.test(path) || (sep === '/' && path.includes('\\'))) {
    throw new Error('Permission denied: invalid project path');
  }
  const base = resolve(root);
  const resource = relative(base, resolve(base, path));
  if (isAbsolute(resource) || resource === '..' || resource.startsWith('..' + sep)) {
    throw new Error('Permission denied: path is outside the project');
  }
  let current = base;
  for (const part of resource.split(sep)) {
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) break;
    if (info.isSymbolicLink()) {
      throw new Error('Permission denied: ambiguous symlink path');
    }
  }
  return resource.split(sep).join('/') || '.';
}

function operation(root, tool, args) {
  const path = value => projectPath(root, value);
  switch (tool) {
    case 'read':
    case 'write':
    case 'edit':
      return { action: tool === 'read' ? 'read' : 'edit', resources: [path(args.path)] };
    case 'patch': {
      const targets = [];
      for (const line of args.patchText.split(/\r?\n/)) {
        const header = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
        if (header) targets.push(path(header[1]));
      }
      if (!targets.length) throw new Error('Permission denied: missing patch targets');
      return { action: 'edit', resources: [...new Set(targets)] };
    }
    case 'grep':
    case 'glob':
      path(args.path ?? '.');
      return { action: tool, resources: [args.pattern] };
    case 'shell': {
      path(args.workdir ?? '.');
      const command = args.command.trim();
      if (!command) throw new Error('Permission denied: missing shell command');
      // Match the command words that OpenCode's scanner would see. Quoted or
      // compound input must retain its exact contents for a permission prompt.
      const simple = /^[\w./+-]+(?: +[\w./:@%+,=-]+)*$/.test(command) &&
        !/^(?:cd|chdir|popd|pushd|push-location|set-location|time|eval)\b/i.test(command) &&
        !(process.platform === 'win32' && command.includes('%'));
      return { action: tool, resources: [simple ? command.replace(/ +/g, ' ') : command], complex: !simple };
    }
    default:
      throw new Error('Permission denied: unknown OpenCode tool');
  }
}

// OpenCode permission wildcards match the whole resource. A terminal " *"
// also matches a bare command such as "git push".
function matches(value, pattern) {
  let source = pattern.replaceAll('\\', '/').replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*').replaceAll('?', '.');
  if (source.endsWith(' .*')) source = source.slice(0, -3) + '( .*)?';
  return new RegExp('^' + source + '$', process.platform === 'win32' ? 'is' : 's').test(value.replaceAll('\\', '/'));
}

function unrestricted(rules, action) {
  for (const rule of rules.toReversed()) {
    if (!matches(action, rule.action)) continue;
    if (rule.effect !== 'allow') return false;
    if (rule.resource === '*') return true;
  }
  return false;
}

// A simple command can still address an external file. Check plain arguments
// (including bare symlink names) and option values relative to the shell cwd.
function mayAccessExternalPath(root, workdir, command) {
  const cwd = resolve(root, workdir ?? '.');
  for (const word of command.split(' ')) {
    for (const value of word.split('=')) {
      if (!value) continue;
      // An attached option path or an intermediate ".." can hide a path
      // component that lexical resolution alone cannot reliably validate.
      if (/^-[^/]*\//.test(value) || /\/\.\.(?:\/|$)/.test(value)) return true;
      try { projectPath(root, resolve(cwd, value)); }
      catch { return true; }
    }
  }
  return false;
}

export async function authorizeNativeTool(ctx, tool, args, context) {
  const { action, resources, complex } = operation(ctx.location.directory, tool, args);
  const { sessionID, agent, messageID, id } = context;
  // OpenCode's private shell scanner checks each command and cd target
  // independently. With restricted rules only accept a simple command.
  const external = action === 'shell' && (complex || mayAccessExternalPath(ctx.location.directory, args.workdir, resources[0]));
  let rules;
  if (!ctx.permission?.assert || external) {
    const [profile, session] = await Promise.all([ctx.agent.get({ agentID: agent }), ctx.session.get({ sessionID })]);
    rules = [...profile.data.permissions, ...(session.permissions ?? [])];
    if ((complex && !unrestricted(rules, 'shell')) || (external && !unrestricted(rules, 'external_directory'))) {
      throw new Error('Permission denied: cannot verify shell command against OpenCode rules');
    }
  }
  if (ctx.permission?.assert) {
    await ctx.permission.assert({ sessionID, agent, source: { type: 'tool', messageID, id }, action, resources, save: resources });
    return;
  }
  // 2.0.27 predates permission.assert. The agent already includes global
  // rules. Session rules come last, and any denied target blocks the call.
  const effects = resources.map(resource => rules.findLast(rule =>
    matches(action, rule.action) && matches(resource, rule.resource))?.effect ?? 'ask');
  if (effects.some(effect => effect !== 'allow' && effect !== 'ask')) throw new Error('Permission denied: ' + action);
  if (effects.includes('ask')) return { action, resources };
}
