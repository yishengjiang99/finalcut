import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.join(here, '..', 'App.css'), 'utf8');
const appJsx = readFileSync(path.join(here, '..', 'App.jsx'), 'utf8');

// Return the bodies of every `@media (max-width: 760px) { ... }` block (brace-matched).
function mobileBlocks(source) {
  const blocks = [];
  const re = /@media\s*\(max-width:\s*760px\)\s*\{/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < source.length && depth > 0) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') depth--;
      i++;
    }
    blocks.push(source.slice(re.lastIndex, i - 1));
  }
  return blocks;
}

describe('mobile Export reachability', () => {
  it('the only Export button lives in the topbar header', () => {
    const headerStart = appJsx.indexOf('<header className="topbar">');
    const headerEnd = appJsx.indexOf('</header>', headerStart);
    expect(headerStart).toBeGreaterThan(-1);
    expect(headerEnd).toBeGreaterThan(headerStart);
    const header = appJsx.slice(headerStart, headerEnd);
    expect(header).toContain('btn-export');
    expect(header).toContain('>Export</button>');
    expect(header).toContain('onClick={handleExport}');
  });

  it('on phone widths the topbar sticks to the top of the scrolling editor', () => {
    // At <=760px .fc.editor becomes the page scroller (overflow-y: auto) and the chat
    // flows visibly, so a non-sticky header scrolls off-screen — taking the only
    // Export button with it (the caption card's "Press Export" then points nowhere).
    const blocks = mobileBlocks(css);
    expect(blocks.length).toBeGreaterThan(0);
    const topbarRule = blocks
      .join('\n')
      .match(/\.fc\.editor\s+\.topbar\s*\{([^}]*)\}/);
    expect(topbarRule, 'a .fc.editor .topbar rule inside the <=760px media query').toBeTruthy();
    expect(topbarRule[1]).toMatch(/position:\s*sticky/);
    expect(topbarRule[1]).toMatch(/top:\s*0/);
  });
});
