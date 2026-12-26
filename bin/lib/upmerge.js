'use strict';
// Which branch a mod checkout is upmerged from, for mods that skip an MC version.

const { git } = require('./git');

// Asks origin itself, as a fetch may not have brought the branch along.
async function originHasBranch(repo, branch) {
  return (await git(repo, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])).trim() !== '';
}

// For a mod without `branch` (it skips that MC version, e.g. no 26-lts release): the branch of the
// next lower version in the config that `has(branch)` says the mod has, or null.
async function branchBelow(config, branch, has) {
  const i = config.versions.findIndex(v => v.branch === branch);
  for (const v of config.versions.slice(0, Math.max(i, 0)).reverse()) {
    if (await has(v.branch)) return v.branch;
  }
  return null;
}

module.exports = { originHasBranch, branchBelow };
