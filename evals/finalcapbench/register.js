// Side-effect import: registers Phase D, E, G, and H FinalCapBench suites
// with Vitest. `npm run test:bench` loads this through
// src/test/finalcap-bench.test.js so the release gate covers all 9 phases.
import './phase-d.js';
import './phase-e.js';
import './phase-g.js';
import './phase-h.js';

export { FINALCAPBENCH_NEW_SUITES, FINALCAPBENCH_PHASES } from './meta.js';
