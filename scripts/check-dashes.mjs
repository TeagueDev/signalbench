// Fails when an em dash (U+2014) is in any file git can see (tracked or new, not ignored).
// House style: none. CI runs the same check, so this keeps "local CI green" honest.
import { execFileSync } from 'node:child_process';

const dash = String.fromCharCode(0x2014);
let hits = '';
try {
  hits = execFileSync(
    'git',
    ['grep', '--untracked', '-n', '-I', '-F', dash, '--', '.', ':!package-lock.json'],
    { encoding: 'utf8' },
  );
} catch (err) {
  if (err.status === 1) process.exit(0); // git grep exits 1 when nothing matched
  throw err;
}
process.stdout.write(hits);
console.error('Em dash found (house style: none).');
process.exit(1);
