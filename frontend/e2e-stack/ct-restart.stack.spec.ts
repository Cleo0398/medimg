import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { syntheticChestXray } from '../e2e/fixtures/png';
import {
  createCase,
  signInToDashboard,
  syntheticTorsoNifti,
  uniqueCode,
  upload,
  watchForErrors,
} from './support';

/**
 * A real worker restart on the CI stack, with no test hook in the worker. Only for the CI step
 * that starts the AI worker with a 60 s CT deadline (deploy/docker-compose.ct-restart.yml):
 * the step sets E2E_CT_RESTART, every other run skips this test.
 *
 * A CT analysis starts, its helper processes are frozen with SIGSTOP from inside the container,
 * and the worker's own deadline watchdog has to end the job and restart the worker. An X-ray
 * job queued behind it must then run. The numbers go to the job summary and the logs to
 * e2e-logs/ct-restart (kept in the failure artifact).
 */

const ROOT = path.resolve(process.cwd(), '..');
const OUT = path.join(ROOT, 'e2e-logs', 'ct-restart');
const COMPOSE = [
  'compose',
  '-f',
  'deploy/docker-compose.yml',
  '-f',
  'deploy/docker-compose.ct-restart.yml',
  '--profile',
  'full',
];
/** The PO's limit: the next job must start within ~60 s of the restart; over 90 s fails. */
const NEXT_JOB_LIMIT_S = 90;

function dc(args: string[], input?: string, timeout = 60_000): string {
  return execFileSync('docker', [...COMPOSE, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    input,
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** Like `dc`, but a container that is restarting at that moment gives '' instead of an error. */
function tryDc(args: string[]): string {
  try {
    return dc(args);
  } catch {
    return '';
  }
}

function inspect(container: string) {
  const [count, started, finished] = execFileSync(
    'docker',
    ['inspect', '-f', '{{.RestartCount}}|{{.State.StartedAt}}|{{.State.FinishedAt}}', container],
    { encoding: 'utf8' },
  )
    .trim()
    .split('|');
  return { restarts: Number(count), startedAt: ms(started), finishedAt: ms(finished) };
}

/** Docker's nanosecond timestamps to epoch milliseconds. */
function ms(stamp: string | undefined): number {
  return Date.parse((stamp ?? '').replace(/(\.\d{3})\d*Z$/, '$1Z'));
}

const heartbeatBack = () =>
  tryDc(['exec', '-T', 'redis', 'redis-cli', '--scan', '--pattern', 'ai:worker:*']).trim() !== '';

async function until(what: string, limitMs: number, ok: () => boolean) {
  const end = Date.now() + limitMs;
  while (Date.now() < end) {
    if (ok()) return Date.now();
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${what} did not happen within ${Math.round(limitMs / 1000)} s`);
}

type LogLine = { ts?: string; msg?: string; [key: string]: unknown };

function parseLog(raw: string): LogLine[] {
  const lines: LogLine[] = [];
  for (const line of raw.split('\n')) {
    const start = line.indexOf('{');
    if (start < 0) continue;
    try {
      lines.push(JSON.parse(line.slice(start)) as LogLine);
    } catch {
      // A stack dump or a partial line: not a log record.
    }
  }
  return lines;
}

const seconds = (from: number, to: number) => Math.round(((to - from) / 1000) * 10) / 10;

test.skip(!process.env.E2E_CT_RESTART, 'runs only in the CI step with the short CT deadline');

test('@ct-restart a frozen CT run ends in a worker restart and the queue moves on', async ({
  page,
  context,
}) => {
  test.setTimeout(600_000);
  mkdirSync(OUT, { recursive: true });
  const metrics: Record<string, number | string> = {};
  const notes: string[] = [];
  try {
    const problems = watchForErrors(page);
    await signInToDashboard(page, 'doctor');

    expect(dc(['exec', '-T', 'ai-worker', 'printenv', 'SEG_TIMEOUT_SECONDS']).trim()).toBe('60');
    const container = dc(['ps', '-q', 'ai-worker']).trim();
    await until('the worker heartbeat', 60_000, heartbeatBack);
    const before = inspect(container);

    // Both studies are ready before the CT starts, so the X-ray can be queued behind it.
    const xrayPage = await context.newPage();
    const xrayCase = uniqueCode('E2E-RST-X');
    const ctCase = uniqueCode('E2E-RST-CT');
    const xrayId = await createCase(xrayPage, xrayCase, 'restart proof, X-ray');
    await upload(
      xrayPage,
      xrayId,
      { name: 'chest.png', mimeType: 'image/png', buffer: syntheticChestXray(512) },
      'Image is ready',
    );
    const ctId = await createCase(page, ctCase, 'restart proof, CT');
    await upload(
      page,
      ctId,
      { name: 'torso.nii.gz', mimeType: 'application/gzip', buffer: syntheticTorsoNifti() },
      'CT volume is ready',
    );

    // Start the CT run, then freeze the helpers as soon as they exist.
    const tStart = Date.now();
    await page.getByRole('button', { name: 'Run AI' }).click();
    await expect(page).toHaveURL(/\/studies\/[0-9a-f-]{36}\?job=/);
    const script = readFileSync(path.join(ROOT, 'deploy/ci/freeze-helpers.sh'), 'utf8');
    let frozenOut: string;
    try {
      frozenOut = dc(['exec', '-T', 'ai-worker', 'sh', '-s', '--', '90'], script, 120_000);
    } catch (error) {
      const out = (error as { stdout?: string }).stdout ?? '';
      writeFileSync(path.join(OUT, 'freeze.txt'), out);
      throw new Error(`no helper process to freeze: ${out}`, { cause: error });
    }
    const tFrozen = Date.now();
    writeFileSync(path.join(OUT, 'freeze.txt'), frozenOut);
    metrics['ct start to helpers frozen (s)'] = seconds(tStart, tFrozen);

    // The X-ray waits in the queue behind the stuck CT.
    await xrayPage.getByRole('button', { name: 'Run AI' }).click();
    await expect(xrayPage).toHaveURL(/\/studies\/[0-9a-f-]{36}\?job=/);

    // The worker restarts itself: the container's restart count goes up by one.
    await until('the worker restart', 180_000, () => inspect(container).restarts > before.restarts);
    const after = inspect(container);
    expect(after.restarts - before.restarts).toBe(1);
    const tExit = after.finishedAt;
    metrics['ct start to worker exit (s)'] = seconds(tStart, tExit);
    metrics['exit to container started (s)'] = seconds(tExit, after.startedAt);
    const tHeartbeat = await until('the heartbeat key back', 120_000, heartbeatBack);
    metrics['exit to heartbeat key back (s)'] = seconds(tExit, tHeartbeat);

    // The queued X-ray runs on the restarted worker.
    await expect(xrayPage.getByText('Done', { exact: true }).first()).toBeVisible({
      timeout: 180_000,
    });
    metrics['exit to X-ray job done (s)'] = seconds(tExit, Date.now());

    // The deadline failure is retryable, so core runs the CT job again (attempt 2) on the
    // restarted worker, whose helpers are not frozen: the doctor gets the result with no action.
    await expect(page.getByText('Done', { exact: true }).first()).toBeVisible({
      timeout: 240_000,
    });
    metrics['exit to CT retry done (s)'] = seconds(tExit, Date.now());

    // The worker log: stacks, the restart lines, the next job's start, no patient data.
    const raw = dc(['logs', '--no-color', '--timestamps', 'ai-worker'], undefined, 120_000);
    writeFileSync(path.join(OUT, 'ai-worker.log'), raw);
    const lines = parseLog(raw);
    const long = lines.find((l) => l.msg === 'job running long' && l.modelCode === 'ct-totalseg');
    expect(long, 'a "job running long" record for the CT').toBeTruthy();
    const processes = (long?.processes ?? []) as { state?: string }[];
    expect(processes.length, 'every process of the container is listed').toBeGreaterThanOrEqual(2);
    expect(
      processes.some((p) => p.state === 'T'),
      'the snapshot shows the frozen helpers (state T)',
    ).toBe(true);
    const restart = lines.find((l) => l.msg === 'job passed its deadline, worker restarting');
    expect(restart, 'the "worker restarting" record').toBeTruthy();
    expect(
      lines.some(
        (l) => l.msg === 'job done' && l.jobId === restart?.jobId && Number(l.attempt) === 2,
      ),
      'the CT job ran again as attempt 2 and finished',
    ).toBe(true);
    expect(lines.some((l) => l.msg === 'worker restarting after a job deadline')).toBe(true);
    const dumps = raw.match(/most recent call first/g)?.length ?? 0;
    metrics['stack dumps in the log'] = dumps;
    expect(dumps, 'stacks dumped at "running long" and at the deadline').toBeGreaterThanOrEqual(2);
    for (const secret of ['torso.nii.gz', 'chest.png', 'X-Amz-', xrayCase, ctCase]) {
      expect(raw.toLowerCase(), `the log must not contain ${secret}`).not.toContain(
        secret.toLowerCase(),
      );
    }
    const next = lines.find((l) => l.msg === 'job started' && ms(l.ts) > tExit);
    expect(next, 'a job started after the restart').toBeTruthy();
    const nextStart = seconds(tExit, ms(next?.ts));
    metrics['exit to next job started (s)'] = nextStart;
    expect(nextStart, `the next job starts within ${NEXT_JOB_LIMIT_S} s`).toBeLessThanOrEqual(
      NEXT_JOB_LIMIT_S,
    );
    if (nextStart > 60)
      notes.push(`The next job started after ${nextStart} s, over the 60 s goal.`);

    // Nothing left behind: no stopped process, no job folder (the container's disk survives a
    // restart, so a folder from the frozen run would still be there).
    const leftovers = `
      for d in /proc/[0-9]*; do
        s=$(sed -n 's/^State:[[:space:]]*\\(.\\).*/\\1/p' "$d/status" 2>/dev/null)
        [ "$s" = T ] && echo "process \${d#/proc/} in state $s: $(tr '\\0' ' ' < $d/cmdline | cut -c1-100)"
      done
      ls -d /tmp/job-* 2>/dev/null
      true`;
    let left = '';
    await until('a clean worker', 30_000, () => {
      left = dc(['exec', '-T', 'ai-worker', 'sh', '-c', leftovers]).trim();
      return left === '';
    }).catch(() => undefined);
    writeFileSync(
      path.join(OUT, 'processes.txt'),
      dc([
        'exec',
        '-T',
        'ai-worker',
        'sh',
        '-c',
        'for d in /proc/[0-9]*; do echo "${d#/proc/} $(tr "\\0" " " < $d/cmdline | cut -c1-120)"; done; ls -la /tmp',
      ]),
    );
    expect(left, 'no stopped process and no /tmp/job-* left').toBe('');
    expect(problems).toEqual([]);
  } finally {
    writeFileSync(path.join(OUT, 'metrics.json'), JSON.stringify(metrics, null, 2));
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) {
      const rows = Object.entries(metrics).map(([k, v]) => `| ${k} | ${v} |`);
      appendFileSync(
        summary,
        [
          '### CT worker restart proof (deadline 60 s, running-long 30 s, CI stack)',
          '',
          '| Measure | Value |',
          '| --- | --- |',
          ...rows,
          '',
          ...notes,
          '',
        ].join('\n'),
      );
    }
  }
});
