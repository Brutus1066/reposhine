// RepoShine: is a GitHub repository ready to be noticed?
// Zero dependencies. The same file runs in the browser, the command line and GitHub Actions.

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** Accepts "owner/name" or any github.com URL. Returns null for anything else. */
export function parseRepo(input) {
  const text = String(input ?? '').trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .split(/[?#]/)[0];
  const [owner, rawName] = text.split('/');
  const name = rawName?.replace(/\.git$/i, '');
  if (!OWNER.test(owner ?? '') || !NAME.test(name ?? '') || name === '.' || name === '..') return null;
  return { owner, name };
}

export class GitHubError extends Error {}

/** Collects everything the checks need. Up to eight requests to the public GitHub API. */
export async function fetchRepo({ owner, name }, { token, fetcher = fetch } = {}) {
  const headers = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  async function get(path, from = name) {
    const res = await fetcher(`https://api.github.com/repos/${owner}/${from}${path}`, { headers });
    if (res.status === 404) return null;
    if (res.status === 429 || (res.status === 403 && res.headers?.get('x-ratelimit-remaining') === '0')) {
      throw new GitHubError('GitHub has limited requests from your connection. Try again in an hour.');
    }
    if (res.status === 403) throw new GitHubError('GitHub refused to share this repository. Try again later.');
    if (!res.ok) throw new GitHubError(`GitHub answered with error ${res.status}. Try again shortly.`);
    return res.json();
  }
  const repo = await get('');
  if (!repo || repo.private) throw new GitHubError('No public repository found with that name.');
  const [community, readme, release, workflows] = await Promise.all([
    get('/community/profile'), get('/readme'), get('/releases/latest'), get('/contents/.github/workflows'),
  ]);
  // GitHub's community profile does not report templates kept in a folder, so look for them.
  // A repository with none of its own uses the ones in the owner's ".github" repository.
  let issueTemplates = Boolean(community?.files?.issue_template);
  for (const from of [name, '.github']) {
    if (issueTemplates) break;
    const list = await get('/contents/.github/ISSUE_TEMPLATE', from);
    issueTemplates = Array.isArray(list) && list.some((f) => /\.(?:md|ya?ml)$/i.test(f.name) && !/^config\.ya?ml$/i.test(f.name));
  }
  const text = readme ? decodeBase64(readme.content) : '';
  // The file list is only fetched when the README points at files in the repository.
  let broken = [];
  if (localTargets(text, readme?.path).length) {
    const listing = await get('/git/trees/HEAD?recursive=1');
    if (listing && !listing.truncated) broken = brokenLinks(text, readme.path, listing.tree);
  }
  return { repo, community, readme: text, readmePath: readme?.path, release, workflows, issueTemplates, broken };
}

const TARGET = String.raw`((?:[^()\s<>"']|\([^()\s]{0,200}\)){1,600})`;
const TARGETS = [
  new RegExp(String.raw`\]\([ \t]*<?${TARGET}`, 'g'),
  /<(?:a|img|video|source)\b[^>]{0,600}?\b(?:href|src)=["']([^"'\n]{1,600})/gi,
  /^[ \t]{0,3}\[[^\]\n]{1,100}\]:[ \t]*<?([^\s>]{1,600})/gm,
  /^\.\. (?:image|figure)::[ \t]*(\S{1,600})/gm,
];

/** Files and folders the README links to inside its own repository, as paths from the root. */
export function localTargets(markdown, readmePath = 'README.md') {
  const text = stripComments(String(markdown).slice(0, README_LIMIT).replace(/\r\n?/g, '\n'));
  const prose = splitReadme(text).prose.filter((line) => !/^(?: {4,}|\t)/.test(line)).join('\n').replace(/`[^`\n]*`/g, '');
  const found = new Map();
  for (const pattern of TARGETS) {
    for (const [, raw] of prose.matchAll(pattern)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/|\?)/i.test(raw)) continue;
      let target = raw.split(/[?#]/)[0];
      try {
        target = decodeURIComponent(target);
      } catch {
        // Not URL encoded; use it as written.
      }
      const parts = target.startsWith('/') ? [] : readmePath.split('/').slice(0, -1);
      let outside = false;
      for (const part of target.split('/')) {
        if (part === '..') outside ||= parts.pop() === undefined;
        else if (part && part !== '.') parts.push(part);
      }
      // Paths that climb above the repository are GitHub's own pages, such as ../../issues.
      if (!outside && parts.length) found.set(parts.join('/'), raw);
    }
  }
  return [...found].map(([path, written]) => ({ path, written }));
}

/** Links that point at nothing. GitHub paths are case sensitive, so "Docs/a.png" is not "docs/a.png". */
export function brokenLinks(markdown, readmePath, tree) {
  const paths = new Set(tree.map((entry) => entry.path));
  const submodules = tree.filter((entry) => entry.type === 'commit').map((entry) => `${entry.path}/`);
  return localTargets(markdown, readmePath)
    .filter(({ path }) => !paths.has(path) && !submodules.some((s) => path.startsWith(s)))
    .map(({ written }) => written)
    .slice(0, 20);
}

function decodeBase64(content) {
  const bin = atob(content.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

const NOT_A_DEMO = /shields\.io|badge|badgen\.net|\/workflows\/|codecov|coveralls|logo|icon|avatar|sponsor|emoji/i;
const README_LIMIT = 200_000;

function stripComments(text) {
  let out = '';
  let from = 0;
  for (;;) {
    const open = text.indexOf('<!--', from);
    if (open < 0) return out + text.slice(from);
    out += text.slice(from, open);
    const close = text.indexOf('-->', open + 4);
    if (close < 0) return out;
    from = close + 3;
  }
}

// Separates prose from code, one line at a time.
function splitReadme(text) {
  const prose = [];
  const code = [];
  let fence = null;
  let blocks = 0;
  for (const line of text.split('\n')) {
    // A row of tildes at least as long as the text above it is a heading underline, not a code fence.
    const above = prose.at(-1)?.trim() ?? '';
    const underline = !fence && above && /^~{3,}[ \t]*$/.test(line) && line.trim().length >= above.length;
    const mark = underline ? undefined : /^[ \t]{0,3}(```|~~~)/.exec(line)?.[1];
    if (fence) {
      if (mark === fence) fence = null;
      else code.push(line);
    } else if (mark) {
      fence = mark;
      blocks++;
    } else {
      if (/^\.\. (?:code-block|code|sourcecode)::|<pre\b/i.test(line) || /::[ \t]*$/.test(line)) blocks++;
      if (/^(?: {3,}|\t)/.test(line)) code.push(line);
      prose.push(line);
    }
  }
  return { prose, code: code.join('\n'), blocks };
}

function headingsIn(prose) {
  const found = [];
  prose.forEach((line, i) => {
    const atx = /^#{1,4}[ \t]+(.*)/.exec(line);
    if (atx) return found.push(atx[1]);
    const html = /<h[1-6]\b[^>]{0,300}>/i.exec(line);
    if (html) return found.push(`${line.slice(html.index + html[0].length)} ${prose[i + 1] ?? ''}`.slice(0, 200).replace(/<[^>]{0,300}>/g, ''));
    // "Title" underlined with ===, --- or ~~~ (Markdown and reStructuredText).
    if (line.trim() && /^(?:={3,}|-{3,}|~{3,}|\^{3,})[ \t]*$/.test(prose[i + 1] ?? '')) found.push(line.trim());
  });
  return found;
}

function hasDemo(text) {
  const sources = [
    /!\[[^\]\n]{0,300}\]\([ \t]*<?([^)\s>]{1,600})/g,
    /<(?:img|video|source)\b[^>]{0,600}?\bsrc=["']([^"'\n]{1,600})/gi,
    /^\.\. (?:image|figure|video)::[ \t]*(\S{1,600})/gm,
    /^[ \t]{0,3}\[[^\]\n]{1,100}\]:[ \t]*(\S{1,600}\.(?:png|jpe?g|gif|webp|mp4|webm))/gim,
  ].flatMap((pattern) => [...text.matchAll(pattern)].map((m) => m[1]));
  return sources.some((src) => !NOT_A_DEMO.test(src)) ||
    /youtube\.com\/watch|youtu\.be\/|asciinema\.org\/a\/|github\.com\/user-attachments\/assets\//i.test(text) ||
    /\]\([^)\s]{0,600}\.(?:gif|mp4|webm)\b/i.test(text);
}

const INSTALL_COMMAND = /\b(?:pip3?|pipx|uv(?: tool)?|npm|pnpm|yarn|cargo|brew|winget|scoop|choco|gem|composer|dotnet(?: tool)?|apt|apt-get|go) (?:install|add|require|i)\b|\bgit clone\b|\bdocker (?:run|pull)\b|\bnpx \S/i;

export function readmeFacts(markdown) {
  const text = stripComments(String(markdown).slice(0, README_LIMIT).replace(/\r\n?/g, '\n'));
  const { prose, code, blocks } = splitReadme(text);
  const headings = headingsIn(prose);
  const heading = (pattern) => headings.some((h) => pattern.test(h));
  const opening = prose.join('\n')
    .replace(/\[!\[[^\]\n]{0,300}\]\([^)\n]{0,600}\)\]\([^)\n]{0,600}\)|!\[[^\]\n]{0,300}\]\([^)\n]{0,600}\)|<[^>]{0,600}>/g, '')
    .replace(/\n{2,}/g, '\n')
    .slice(0, 1500)
    .split('\n')
    .map((line) => line.replace(/^[>*_ \t]+/, ''))
    .some((line) => !/^[#|\-=]/.test(line) && line.split(/\s+/).filter(Boolean).length >= 8);
  return {
    length: text.length,
    opening,
    visual: hasDemo(prose.join('\n')),
    install: blocks > 0 && (heading(/install|quick ?start|getting started|setup|download/i) || INSTALL_COMMAND.test(code)),
    usage: blocks > 0 && heading(/usage|example|how to|commands|quick ?start/i),
  };
}

const LANG_TOPICS = { Rust: 'rust', Python: 'python', TypeScript: 'typescript', JavaScript: 'javascript', PowerShell: 'powershell', 'C#': 'csharp', Go: 'golang' };
const WORD_TOPICS = { cli: /\bcli\b|command.line/i, tui: /\btui\b|terminal ui/i, 'developer-tools': /developer|devtool/i, windows: /windows/i, linux: /linux/i, privacy: /privacy|offline|no telemetry/i, security: /security|encrypt/i, productivity: /productivity|workflow/i };

export function suggestTopics({ repo, readme }) {
  const text = `${repo.description ?? ''}\n${readme.slice(0, 3000)}`;
  const found = Object.entries(WORD_TOPICS).filter(([, p]) => p.test(text)).map(([t]) => t);
  const all = [LANG_TOPICS[repo.language], ...found, 'open-source'].filter(Boolean);
  return [...new Set(all)].filter((t) => !(repo.topics ?? []).includes(t)).slice(0, 8);
}

export function mitLicense(holder, year) {
  return `MIT License

Copyright (c) ${year} ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
}

/** Scores a repository. `now` is passed in so results can be tested. */
export function evaluate(data, now = Date.now()) {
  const { repo, community, readme, release, workflows } = data;
  const files = community?.files ?? {};
  const facts = readmeFacts(readme);
  const base = repo.html_url;
  const path = (value) => value.split('/').map(encodeURIComponent).join('/');
  const branch = path(repo.default_branch);
  const newFile = (filename, value) => `${base}/new/${branch}?filename=${encodeURIComponent(filename)}&value=${encodeURIComponent(value)}`;
  const editReadme = `${base}/edit/${branch}/${path(data.readmePath ?? 'README.md')}`;
  const addReadme = readme ? editReadme : newFile('README.md', `# ${repo.name}\n\nOne sentence on what it does and who it is for.\n\n## Install\n\n## Usage\n`);
  const description = (repo.description ?? '').trim();
  const topics = suggestTopics(data);
  const days = Math.floor((now - Date.parse(repo.pushed_at)) / 86400000);

  const check = (id, points, ok, title, why, action, url, copy) => ({ id, points, ok: Boolean(ok), title, why, action, url, copy });
  const checks = [
    check('description', 10, description.length >= 30 && description.length <= 200, 'A description that explains it',
      'It is the line people read in search results and shared links.',
      'On the repository page, edit "About" and write one sentence of 30 to 200 characters.', base),
    check('visual', 12, facts.visual, 'A screenshot or demo in the README',
      'People decide from a picture before they read.', 'Add a screenshot or short GIF near the top.', addReadme, '![What it looks like](docs/screenshot.png)'),
    check('install', 12, facts.install, 'Copy-and-paste install steps',
      'If trying it takes guesswork, most visitors leave.', 'Add an "Install" heading with the exact command.', addReadme, '## Install\n\n```sh\n# the one command that installs it\n```'),
    check('topics', 10, (repo.topics ?? []).length >= 5, 'Five or more topics',
      'Topics are how GitHub search and topic pages find you.', 'On the repository page, edit "About" and add topics.', base, topics.join(' ')),
    check('license', 10, repo.license || files.license, 'A licence',
      'Without one nobody may legally use or contribute to the code.', 'Add an MIT licence in one click, or choose another.',
      newFile('LICENSE', mitLicense(repo.owner.login, new Date(now).getUTCFullYear()))),
    check('readme', 8, facts.length >= 600, 'A README with some substance',
      'A very short README looks like an unfinished project.', 'Say what it does, who it is for and how to use it.', addReadme),
    check('release', 8, release, 'A published release',
      'Releases give people something to download and followers something to hear about.', 'Publish version 1.0.0 with short notes.', `${base}/releases/new`),
    check('opening', 6, facts.opening, 'A plain sentence at the top',
      'Visitors should learn what it is without scrolling.', 'Put one full sentence under the title, before badges and tables.', addReadme),
    check('usage', 6, facts.usage, 'A usage example',
      'An example shows what using it feels like.', 'Add a "Usage" heading with a real command and its result.', addReadme, '## Usage\n\n```sh\n# a real example\n```'),
    check('fresh', 5, days <= 180, 'Updated in the last six months',
      'A quiet repository looks abandoned.', 'Ship a small fix or refresh the docs.', base),
    check('homepage', 4, repo.homepage, 'A website link',
      'It sends people to your demo, docs or home page.', 'On the repository page, edit "About" and add the website.', base),
    check('ci', 4, Array.isArray(workflows) && workflows.length, 'Automated checks',
      'A passing build tells people the code works.', 'Add a GitHub Actions workflow.', `${base}/actions/new`),
    check('contributing', 3, files.contributing, 'A contributing guide',
      'It tells would-be helpers they are welcome.', 'Add CONTRIBUTING.md.',
      newFile('CONTRIBUTING.md', `# Contributing to ${repo.name}\n\nThanks for helping.\n\n1. Open an issue describing the bug or idea.\n2. Fork, make the change and test it.\n3. Open a pull request that links the issue.\n`)),
    check('templates', 2, files.issue_template || data.issueTemplates, 'An issue template',
      'Better bug reports with less back and forth.', 'Add a bug report template.',
      newFile('.github/ISSUE_TEMPLATE/bug_report.md', '---\nname: Bug report\nabout: Something is not working\n---\n\n**What happened**\n\n**What you expected**\n\n**Steps to reproduce**\n\n**Version and operating system**\n')),
  ];

  const score = checks.reduce((sum, c) => sum + (c.ok ? c.points : 0), 0);
  const grade = score >= 90 ? 'Shining' : score >= 70 ? 'Nearly there' : score >= 40 ? 'Easy to miss' : 'Hidden';
  return {
    score, grade, checks,
    broken: data.broken ?? [],
    editReadme,
    fixes: checks.filter((c) => !c.ok).sort((a, b) => b.points - a.points),
    repo: { fullName: repo.full_name, name: repo.name, description, language: repo.language, stars: repo.stargazers_count, url: base, archived: repo.archived },
  };
}

export function launchPost({ repo }) {
  const about = repo.description ? repo.description.replace(/\s+/g, ' ').replace(/[.!]*$/, '.') : 'A small open source tool.';
  const text = `${repo.name}: ${about}`;
  return `${text.length > 230 ? `${text.slice(0, 227)}...` : text}\n\n${repo.url}`;
}

export const badgeMarkdown = ({ score, repo }) =>
  `[![RepoShine ${score}/100](https://img.shields.io/badge/RepoShine-${score}%2F100-0b6e7a)](https://kindware.dev/reposhine/?repo=${repo.fullName})`;
