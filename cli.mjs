#!/usr/bin/env node
// Usage: reposhine owner/name [--min 70] [--json]
import { appendFile } from 'node:fs/promises';
import { parseRepo, fetchRepo, evaluate } from './core.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const minAt = args.indexOf('--min');
const min = minAt >= 0 ? Number(args[minAt + 1]) : 0;
const target = args.find((a, i) => !a.startsWith('--') && (minAt < 0 || i !== minAt + 1));
// Text from GitHub is stripped of control characters before it reaches the terminal.
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

const ref = parseRepo(target);
if (!ref || Number.isNaN(min)) {
  console.error('Usage: reposhine owner/name [--min 70] [--json]');
  process.exit(2);
}

try {
  const report = evaluate(await fetchRepo(ref, { token: process.env.GITHUB_TOKEN }));
  if (flag('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\n${clean(report.repo.fullName)}: ${report.score}/100 (${report.grade})\n`);
    for (const c of report.checks) console.log(`  ${c.ok ? 'pass' : 'MISS'}  ${c.title}${c.ok ? '' : ` (+${c.points})\n        ${c.action}`}`);
    if (report.broken.length) console.log(`\nBroken links in the README (not scored):\n${report.broken.map((b) => `  ${clean(b)}`).join('\n')}`);
    console.log(`\nOne-click fixes: https://kindware.dev/reposhine/?repo=${report.repo.fullName}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = report.fixes.map((c) => `| ${c.points} | ${c.title} | ${c.action} |`).join('\n');
    const dead = report.broken.length ? `\n### Broken links in the README\n\n${report.broken.map((b) => `- \`${clean(b).replaceAll('`', '')}\``).join('\n')}\n` : '';
    await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `## RepoShine: ${report.score}/100 (${report.grade})\n\n${rows ? `| Points | Missing | Fix |\n|---|---|---|\n${rows}\n` : 'Everything passes.\n'}${dead}\n[One-click fixes](https://kindware.dev/reposhine/?repo=${report.repo.fullName})\n`);
  }
  process.exitCode = report.score < min ? 1 : 0;
} catch (error) {
  console.error(clean(error.message));
  process.exitCode = 2;
}
