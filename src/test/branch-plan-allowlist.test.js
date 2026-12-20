// #228 drift guard: the branch-plan allowlist (BRANCH_PLAN_KNOWN_TOOLS in
// src/server/editBranches.js) must cover every tool the web executor can
// dispatch, or a legitimate plan step becomes unsaveable as a branch. If this
// fails, add the new executor tool to the catalogs or to the named lists in
// editBranches.js — do not delete the assertion.
import { describe, it, expect } from 'vitest';
import { toolFunctions } from '../toolFunctions.js';
import { BRANCH_PLAN_KNOWN_TOOLS } from '../server/editBranches.js';

describe('branch plan allowlist covers the web executor', () => {
  it('contains every toolFunctions key', () => {
    const missing = Object.keys(toolFunctions).filter((name) => !BRANCH_PLAN_KNOWN_TOOLS.has(name));
    expect(missing).toEqual([]);
  });
});
