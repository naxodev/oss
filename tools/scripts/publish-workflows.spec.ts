import { expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Job {
  if?: string;
  permissions?: unknown;
  environment?: string;
  steps: {
    name?: string;
    id?: string;
    run?: string;
    if?: string;
    uses?: string;
    with?: Record<string, unknown>;
    env?: Record<string, string>;
  }[];
}

function workflow(name: string) {
  return Bun.YAML.parse(
    readFileSync(`.github/workflows/${name}.yml`, 'utf8')
  ) as {
    on: Record<string, unknown>;
    permissions: unknown;
    jobs: Record<string, Job>;
  };
}

const production = workflow('publish');
const preview = workflow('preview');
const publisher = production.jobs['publish-production'];
const previewJob = preview.jobs.preview;
const unpublished = "steps.published.outputs.skip != 'true'";

function step(job: Job, name: string) {
  const found = job.steps.find((s) => s.name === name);
  if (!found) throw new Error(`Missing step: ${name}`);
  return found;
}

function fixture(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'release-workflow-'));
  try {
    symlinkSync(join(process.cwd(), 'tools'), join(dir, 'tools'), 'dir');
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function bash(
  script: string | undefined,
  cwd: string,
  env: Record<string, string>
) {
  if (!script) throw new Error('Expected a workflow run step');
  return Bun.spawnSync(['bash', '-eu', '-o', 'pipefail', '-c', script], {
    cwd,
    env: { ...process.env, ...env },
  }).exitCode;
}

it('limits publishing to tag pushes and default-branch recovery', () => {
  expect(publisher.if).toBe(
    "(github.event_name == 'push' && !github.event.deleted) || (github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch))"
  );
  expect(production.on.push).toEqual({ tags: ['gonx@v*', 'nx-cloudflare@v*'] });
  const checkout = publisher.steps.find((s) =>
    s.uses?.startsWith('actions/checkout@')
  );
  expect(checkout?.with?.ref).toBe('${{ github.sha }}');
  const build = step(publisher, 'Build package');
  expect(build.env?.NX_NO_CLOUD).toBe('true');
  expect(build.run).toContain('--skip-nx-cache');
});

it.skipIf(process.platform === 'win32')(
  'permits a new manual release only at the attested commit',
  () => {
    const guard = step(publisher, 'Check manual release commit');
    expect(guard.if).toBe(
      `github.event_name == 'workflow_dispatch' && ${unpublished}`
    );
    expect(publisher.steps.indexOf(guard)).toBeLessThan(
      publisher.steps.indexOf(step(publisher, 'Build package'))
    );
    fixture((dir) => {
      const git = (...args: string[]) => {
        const result = Bun.spawnSync(['git', ...args], { cwd: dir });
        if (result.exitCode !== 0) throw Error(result.stderr.toString());
        return result.stdout.toString().trim();
      };
      git('init', '-q');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-qm',
        'release'
      );
      git('-c', 'tag.gpgSign=false', 'tag', 'gonx@v1.0.0');
      const env = {
        RELEASE_TAG: 'gonx@v1.0.0',
        GITHUB_SHA: git('rev-parse', 'HEAD'),
      };
      expect(bash(guard.run, dir, env)).toBe(0);
      expect(
        bash(guard.run, dir, { ...env, GITHUB_SHA: '0'.repeat(40) })
      ).not.toBe(0);
      expect(
        bash(guard.run, dir, { ...env, RELEASE_TAG: 'gonx@v2.0.0' })
      ).not.toBe(0);
    });
  }
);

it.skipIf(process.platform === 'win32')(
  'rejects a wrong name or version at either manifest boundary',
  () => {
    fixture((dir) => {
      for (const [name, path] of [
        ['Assert source manifest matches tag', 'packages'],
        ['Assert dist manifest matches tag', 'dist/packages'],
      ]) {
        const guard = step(publisher, name);
        expect(guard.if).toBe(unpublished);
        const folder = join(dir, path, 'gonx');
        mkdirSync(folder, { recursive: true });
        for (const [pkg, version, ok] of [
          ['@naxodev/gonx', '1.0.0', true],
          ['@naxodev/nx-cloudflare', '1.0.0', false],
          ['@naxodev/gonx', '1.0.1', false],
        ] as const) {
          writeFileSync(
            join(folder, 'package.json'),
            JSON.stringify({ name: pkg, version })
          );
          expect(
            bash(guard.run, dir, { PROJECT: 'gonx', VERSION: '1.0.0' }) === 0
          ).toBe(ok);
        }
      }
    });
  }
);

it('only uploads previews for opted-in PRs and retains them for 14 days', () => {
  expect(previewJob.if).toContain(
    'github.event.pull_request.head.repo.full_name == github.repository &&'
  );
  expect(previewJob.if).toContain(
    "contains(github.event.pull_request.labels.*.name, 'publish-preview')"
  );
  expect(previewJob.if).toContain(
    "(github.event.action != 'labeled' || github.event.label.name == 'publish-preview') &&"
  );
  const upload = previewJob.steps.find((s) =>
    s.uses?.startsWith('actions/upload-artifact@')
  );
  expect(upload?.with).toMatchObject({
    path: '${{ runner.temp }}/preview/*.tgz',
    'retention-days': 14,
    'if-no-files-found': 'error',
  });
});

it.skipIf(process.platform === 'win32')(
  'packs two distinct installable preview archives or fails the job',
  () => {
    fixture((dir) => {
      const pack = step(previewJob, 'Pack and check preview archives').run;
      const env = { VERSION: '0.0.0-pr.233.1.1', RUNNER_TEMP: dir };
      for (const project of ['gonx', 'nx-cloudflare']) {
        const folder = join(dir, 'dist/packages', project);
        mkdirSync(join(folder, 'src'), { recursive: true });
        writeFileSync(join(folder, 'src/index.js'), 'module.exports = {};');
        writeFileSync(
          join(folder, 'package.json'),
          JSON.stringify({
            name: `@naxodev/${project}`,
            version: env.VERSION,
            main: './src/index.js',
          })
        );
      }
      expect(bash(pack, dir, env)).toBe(0);
      for (const project of ['gonx', 'nx-cloudflare']) {
        const archive = join(
          dir,
          'preview',
          `naxodev-${project}-${env.VERSION}.tgz`
        );
        const manifest = Bun.spawnSync([
          'tar',
          '-xOzf',
          archive,
          'package/package.json',
        ]);
        expect(JSON.parse(manifest.stdout.toString())).toMatchObject({
          name: `@naxodev/${project}`,
          version: env.VERSION,
        });
      }
      rmSync(join(dir, 'preview'), { recursive: true });
      rmSync(join(dir, 'dist/packages/nx-cloudflare/src/index.js'));
      expect(bash(pack, dir, env)).not.toBe(0);
    });
  },
  30000
);

it('keeps PR builds read-only and grants npm identity only to the production job', () => {
  expect(Object.keys(production.on).sort()).toEqual([
    'push',
    'workflow_dispatch',
  ]);
  expect(Object.keys(preview.on)).toEqual(['pull_request']);
  expect(publisher.environment).toBe('production');
  expect(publisher.permissions).toEqual({
    contents: 'read',
    'id-token': 'write',
  });
  for (const pipeline of [production, preview]) {
    expect(pipeline.permissions).toEqual({ contents: 'read' });
    for (const job of Object.values(pipeline.jobs)) {
      if (job !== publisher) {
        expect(job.permissions ?? pipeline.permissions).toEqual({
          contents: 'read',
        });
      }
    }
  }
});

it('passes release coordinates as data instead of inserting them into shell source', () => {
  for (const { run } of publisher.steps) {
    if (run) expect(run).not.toContain('${{');
  }
});

it.skipIf(process.platform === 'win32')(
  'derives publish coordinates only from supported release tags',
  () => {
    const script = publisher.steps.find((step) => step.id === 'meta')?.run;
    if (!script) throw new Error('Missing release resolver');
    const dir = mkdtempSync(join(tmpdir(), 'release-tag-'));
    const output = join(dir, 'output');
    const resolve = (tag: string) => {
      writeFileSync(output, '');
      return Bun.spawnSync(['bash', '-eu', '-o', 'pipefail', '-c', script], {
        env: { ...process.env, GITHUB_OUTPUT: output, RELEASE_TAG: tag },
      }).exitCode;
    };
    try {
      for (const [project, version, distTag] of [
        ['gonx', '5.0.1', 'latest'],
        ['nx-cloudflare', '8.1.0-rc.2', 'next'],
        ['gonx', '9007199254740991.0.0', 'latest'],
      ]) {
        const tag = `${project}@v${version}`;
        expect(resolve(tag)).toBe(0);
        expect(readFileSync(output, 'utf8').trim().split('\n')).toEqual([
          `tag=${tag}`,
          `project=${project}`,
          `version=${version}`,
          `dist_tag=${distTag}`,
        ]);
      }
      for (const tag of [
        'other@v1.0.0',
        'gonx@v01.0.0',
        'gonx@v1.0.0-01',
        'gonx@v1.0',
        'gonx@v1.2.3\nextra',
        'gonx@v9007199254740992.0.0',
      ]) {
        expect(resolve(tag)).not.toBe(0);
        expect(readFileSync(output, 'utf8')).toBe('');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
