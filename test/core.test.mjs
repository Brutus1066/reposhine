import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRepo, readmeFacts, evaluate, fetchRepo, launchPost, badgeMarkdown, brokenLinks, localTargets } from '../core.mjs';

const now = Date.parse('2026-12-07T00:00:00Z');
const good = `# Tool\n\nTool is a small command line program that renames your photos safely.\n\n![shot](docs/shot.png)\n\n## Install\n\n\`\`\`sh\ncargo install tool\n\`\`\`\n\n## Usage\n\n\`\`\`sh\ntool ./photos\n\`\`\`\n${'More detail. '.repeat(60)}`;
const repo = (over = {}) => ({
  full_name: 'me/tool', name: 'tool', owner: { login: 'me' }, html_url: 'https://github.com/me/tool', default_branch: 'main',
  description: 'Renames your photos safely from the command line.', homepage: 'https://x.dev', language: 'Rust',
  topics: ['a', 'b', 'c', 'd', 'e'], license: { key: 'mit' }, pushed_at: '2026-12-01T00:00:00Z', stargazers_count: 1, ...over,
});
const full = { repo: repo(), community: { files: { contributing: {}, issue_template: {} } }, readme: good, release: { tag_name: 'v1' }, workflows: [{}] };
const empty = { repo: repo({ description: null, homepage: '', topics: [], license: null, pushed_at: '2020-01-01T00:00:00Z' }), community: { files: {} }, readme: '', release: null, workflows: null };

test('parses names and URLs, refuses the rest', () => {
  for (const ok of ['me/tool', 'https://github.com/me/tool', 'github.com/me/tool.git', 'https://github.com/me/tool/issues?x=1', 'git@github.com:me/tool.git']) {
    assert.deepEqual(parseRepo(ok), { owner: 'me', name: 'tool' }, ok);
  }
  for (const bad of ['', 'tool', 'me/..', '../etc', 'me/<script>', 'https://evil.com/me/tool', 'a b/c']) assert.equal(parseRepo(bad), null, bad);
});
test('weights add to 100 and a complete repo scores 100', () => {
  const report = evaluate(full, now);
  assert.equal(report.checks.reduce((s, c) => s + c.points, 0), 100);
  assert.deepEqual(report.fixes.map((f) => f.id), []);
  assert.equal(report.score, 100);
});
test('an empty repo scores 0 with the biggest fixes first', () => {
  const report = evaluate(empty, now);
  assert.equal(report.score, 0);
  assert.equal(report.grade, 'Hidden');
  assert.equal(report.fixes[0].points, 12);
  assert.ok(report.fixes.every((f) => f.url.startsWith('https://github.com/me/tool')));
});
test('badges are not screenshots', () =>
  assert.equal(readmeFacts('![ci](https://img.shields.io/badge/x-y-green)').visual, false));
test('commented out sections do not count', () =>
  assert.equal(readmeFacts('<!-- ## Install\n```\nnpm install x\n``` -->').install, false));
test('suggested post and badge', () => {
  const report = evaluate(full, now);
  assert.match(launchPost(report), /^tool: Renames .*\.\n\nhttps:\/\/github\.com\/me\/tool$/);
  assert.match(badgeMarkdown(report), /RepoShine-100%2F100.*repo=me\/tool\)$/);
});

const respond = (map) => async (url) => {
  const path = url.replace('https://api.github.com/repos/me/tool', '');
  const [status, body] = map[path] ?? [404, null];
  return { status, ok: status < 300, json: async () => body };
};
test('fetch decodes the readme and tolerates missing parts', async () => {
  const data = await fetchRepo({ owner: 'me', name: 'tool' }, { fetcher: respond({ '': [200, repo()], '/readme': [200, { content: Buffer.from('héllo').toString('base64') }] }) });
  assert.equal(data.readme, 'héllo');
  assert.equal(data.release, null);
});
test('fetch explains rate limits and private or missing repos', async () => {
  await assert.rejects(fetchRepo({ owner: 'me', name: 'tool' }, { fetcher: respond({ '': [429, {}] }) }), /limited requests/);
  await assert.rejects(fetchRepo({ owner: 'me', name: 'tool' }, { fetcher: respond({}) }), /No public repository/);
  await assert.rejects(fetchRepo({ owner: 'me', name: 'tool' }, { fetcher: respond({ '': [200, repo({ private: true })] }) }), /No public repository/);
});

const tree = [{ path: 'docs', type: 'tree' }, { path: 'docs/shot.png', type: 'blob' }, { path: 'LICENSE', type: 'blob' }, { path: 'a b (1).md', type: 'blob' }, { path: 'vendor/lib', type: 'commit' }];
test('finds links to files that are not there', () => {
  const readme = '![a](docs/shot.png) ![b](Docs/shot.png) [c](missing.md) <img src="/gone.gif"> [![l](https://x/b.svg)](LICENSE)\n\n[ref]: ./nope.txt';
  assert.deepEqual(brokenLinks(readme, 'README.md', tree).sort(), ['./nope.txt', '/gone.gif', 'Docs/shot.png', 'missing.md']);
});
test('does not flag web links, anchors, GitHub pages, code, folders or submodules', () => {
  const readme = '[a](https://x.dev) [b](#usage) [c](mailto:a@b.c) [d](../../issues) [e](docs/) [f](a%20b%20(1).md) [g](vendor/lib/x.md) [h](LICENSE#top) `[i](no.md)`\n```\n[j](no.md)\n```\n<!-- [k](no.md) -->';
  assert.deepEqual(brokenLinks(readme, 'README.md', tree), []);
});
test('links are resolved from the folder the README is in', () =>
  assert.deepEqual(localTargets('![a](shot.png) [b](../LICENSE)', 'docs/README.md').map((l) => l.path), ['docs/shot.png', 'LICENSE']));
test('a hostile README does not slow the link check', () => {
  const start = performance.now();
  for (const unit of ['](', '](a(', '<a ', '[x]:', '`']) localTargets(unit.repeat(200_000 / unit.length));
  assert.ok(performance.now() - start < 3000);
});
test('the file list is requested only when the README links to files', async () => {
  const asked = [];
  const readme = (text) => async (url) => {
    asked.push(url);
    const body = url.endsWith('/tool') ? repo() : url.endsWith('/readme') ? { path: 'README.md', content: Buffer.from(text).toString('base64') } : url.includes('/git/trees/') ? { tree, truncated: false } : null;
    return { status: body ? 200 : 404, ok: Boolean(body), json: async () => body };
  };
  assert.deepEqual((await fetchRepo({ owner: 'me', name: 'tool' }, { fetcher: readme('[x](gone.md)') })).broken, ['gone.md']);
  asked.length = 0;
  await fetchRepo({ owner: 'me', name: 'tool' }, { fetcher: readme('[x](https://x.dev)') });
  assert.ok(!asked.some((u) => u.includes('/git/trees/')));
});

const quick = (fn) => {
  const start = performance.now();
  fn();
  assert.ok(performance.now() - start < 1500, `took ${Math.round(performance.now() - start)} ms`);
};

test('hostile READMEs do not freeze the check', () => {
  for (const unit of ['![', '<img ', '\n', '<!--', '```\n', '<h2 ', '[![', '](', '<']) quick(() => readmeFacts(unit.repeat(1_000_000 / unit.length)));
});

const block = '\n```sh\nyarn add thing\n```\n';
test('headings written in HTML, underlined or reStructuredText count', () => {
  for (const readme of [`<h2>Installation</h2>${block}<h2 align="center">Usage</h2>`, `Installation\n------------${block}Usage\n-----`,
    'Installation\n------------\n\n.. code-block:: sh\n\n   pip install thing\n\nUsage\n~~~~~\n']) {
    const facts = readmeFacts(readme);
    assert.ok(facts.install && facts.usage, readme);
  }
  assert.ok(readmeFacts('.. image:: docs/shot.png').visual);
});
test('logos, prose and code comments are not mistaken for demos or sections', () => {
  assert.equal(readmeFacts('<img src="assets/logo.svg">').visual, false);
  assert.equal(readmeFacts('Convert PNG to .gif and .mp4 files').visual, false);
  assert.equal(readmeFacts('Here we go - enjoy it\n```\nx\n```').install, false);
  assert.equal(readmeFacts('```sh\n# Usage\n```').usage, false);
  assert.ok(readmeFacts('![demo](demo.gif)').visual);
});
test('a banner in a code block does not hide the opening sentence', () =>
  assert.ok(readmeFacts('```\n' + '####\n'.repeat(500) + '```\nA tool that shows what is using a port and stops it.').opening));
test('a refusal is not reported as a rate limit', async () => {
  const fetcher = async () => ({ status: 403, ok: false, headers: new Headers({ 'x-ratelimit-remaining': '50' }) });
  await assert.rejects(fetchRepo({ owner: 'a', name: 'b' }, { fetcher }), /refused/);
});

test('issue templates kept in a folder are found, in the repo or the shared .github repo', async () => {
  const base = 'https://api.github.com/repos/a/';
  const check = async (found) => {
    const fetcher = async (url) => {
      const body = url === `${base}b` ? { private: false } : url === `${base}${found}/contents/.github/ISSUE_TEMPLATE` ? [{ name: 'bug_report.md' }] : null;
      return { status: body ? 200 : 404, ok: Boolean(body), json: async () => body };
    };
    return (await fetchRepo({ owner: 'a', name: 'b' }, { fetcher })).issueTemplates;
  };
  assert.equal(await check('b'), true);
  assert.equal(await check('.github'), true);
  assert.equal(await check('elsewhere'), false);
});
