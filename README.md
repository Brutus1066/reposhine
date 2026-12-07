# RepoShine

RepoShine tells you whether your GitHub repository is ready to be noticed, and gives you the fix for everything it is missing.

It checks 14 things that decide whether a visitor stays: description, screenshot, install steps, topics, licence, releases and more. Each gets points, for a score out of 100. No AI, no account, no dependencies.

![A RepoShine report: a score of 75 out of 100 and the three fixes, biggest first](docs/report.png)

## Install

Nothing to install. With Node 20 or newer, run it straight from GitHub:

```sh
npx github:Brutus1066/reposhine owner/name
```

## Try it in your browser

**https://kindware.dev/reposhine/** adds one-click fixes, a social preview image and a launch post.

## Command line options

 `--min 70` exits with an error below that score, `--json` prints the full report.
Set `GITHUB_TOKEN` to raise GitHub's request limit.

## Usage in GitHub Actions

```yaml
name: RepoShine
on:
  workflow_dispatch:
  schedule:
    - cron: '0 9 * * 1'
permissions:
  contents: read
jobs:
  shine:
    runs-on: ubuntu-latest
    steps:
      - uses: Brutus1066/reposhine@v1
        with:
          min-score: '70'
```

The score and what to fix appear in the job summary.

## Broken README links

RepoShine also lists images and links in your README that point at files which are not in the repository, including wrong upper or lower case. They are reported alongside the score and do not change it.

## What the score means

| Score | Grade |
|---|---|
| 90 to 100 | Shining |
| 70 to 89 | Nearly there |
| 40 to 69 | Easy to miss |
| 0 to 39 | Hidden |

The score measures presentation, not code quality.

MIT licensed. Made by [Kindware](https://kindware.dev).
