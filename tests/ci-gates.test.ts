/**
 * What can stop a release.
 *
 * A merge to master releases through CI → Artifact Build → Deploy QA, and the
 * first step waits for the whole CI workflow to succeed. The iOS build ran
 * inside CI, on GitHub's macOS runners, and twice in a day (2026-12-07 and
 * -08) those runners never arrived: the job was cancelled unstarted, CI
 * "failed", and a website release waited on an app nobody was shipping —
 * Deploy QA publishes the web, the API and the worker, never the iOS app.
 * The product owner decided on 2026-12-08 that the iOS build should not gate
 * a deploy. It runs in a workflow of its own, on every pull request and
 * every master push as before, and still shows red when it fails.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');

describe('the release gate', () => {
  it('the CI workflow that gates a deploy runs no macOS job', () => {
    const ci = read('ci.yml');
    expect(ci).not.toMatch(/runs-on:\s*macos/);
    expect(ci).not.toMatch(/^\s{2}ios-build:/m);
    // And Artifact Build still waits for that CI to succeed.
    expect(read('artifact-build.yml')).toMatch(/workflows:\s*\[CI\]/);
  });

  it('the iOS build still runs, in its own workflow, on pull requests and master pushes', () => {
    const ios = read('ios.yml');
    expect(ios).toMatch(/^name:\s*iOS\s*$/m);
    expect(ios).toMatch(/^\s{2}ios-build:/m);
    expect(ios).toMatch(/runs-on:\s*macos-15/);
    expect(ios).toMatch(/push:\s*\n\s*branches:\s*\[master\]/);
    expect(ios).toMatch(/^\s{2}pull_request:/m);
    // Nothing waits on it to release.
    for (const f of ['artifact-build.yml', 'deploy.yml']) expect(read(f)).not.toMatch(/workflows:\s*\[[^\]]*iOS/);
  });
});
