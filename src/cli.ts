#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ConfigError, loadConfig } from './config.js';
import { runAudit } from './runner.js';
import type { AuditReport, CheckResult } from './types.js';
import { CODE_AUDIT_VERSION } from './version.js';

const HELP = `code-audit — run configured audit checks and write an evidence bundle.

Usage:
  code-audit [options]
  code-audit init [--repo <path>] [--config <path>]
  code-audit validate [--repo <path>] [--config <path>]
  code-audit --list-profiles [--repo <path>] [--config <path>]

Options:
  --repo <path>      repository to audit (default: current directory)
  --config <path>    audit config, relative to repo (default: audit.config.json)
  --profile <name>   run only the checks listed in the named config profile
  --out <path>       output directory, relative to repo (default: .code-audit)
  --progress         print [running]/[done] and live child output (first 200 lines/check) on stderr
  --verbose          print the stderr tail of failed checks
  --json             stdout is one machine-readable JSON summary
  --quiet            suppress per-check and metadata lines; keep failures/summary
  --list-profiles    list profiles from the config and exit
  --help, -h         show this help
  --version, -v      show version

Profiles are read from config.profiles. If you omit --profile, every check runs.

Exit codes:
  0  all required checks passed
  1  at least one required check failed, timed out, or failed to start
  2  invalid arguments or invalid config
`;

type Command = 'run' | 'init' | 'validate';

interface CliOptions {
  command: Command;
  repo: string;
  config: string;
  profile?: string;
  out: string;
  progress: boolean;
  verbose: boolean;
  json: boolean;
  quiet: boolean;
  listProfiles: boolean;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    command: 'run',
    repo: process.cwd(),
    config: 'audit.config.json',
    out: '.code-audit',
    progress: false,
    verbose: false,
    json: false,
    quiet: false,
    listProfiles: false,
    help: false,
    version: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      options.version = true;
      continue;
    }
    if (arg === '--progress') {
      options.progress = true;
      continue;
    }
    if (arg === '--verbose') {
      options.verbose = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--quiet') {
      options.quiet = true;
      continue;
    }
    if (arg === '--list-profiles') {
      options.listProfiles = true;
      continue;
    }
    if (arg === '--repo' || arg === '--config' || arg === '--profile' || arg === '--out') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      index += 1;
      if (arg === '--repo') options.repo = value;
      if (arg === '--config') options.config = value;
      if (arg === '--profile') options.profile = value;
      if (arg === '--out') options.out = value;
      continue;
    }
    if (arg === 'init' || arg === 'validate') {
      options.command = arg;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }

  return options;
}

const useColor = Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined;
function paint(text: string, code: number): string {
  return useColor ? `\u001b[${code}m${text}\u001b[0m` : text;
}

function statusLabel(result: CheckResult): string {
  if (result.status === 'passed') return paint(result.status, 32);
  if (result.status === 'timeout') return paint(result.status, 33);
  return paint(result.status, 31);
}

function evidencePath(report: AuditReport, check: CheckResult): string {
  return check.stderrBytes > 0 ? join(report.outDir, check.stderrPath) : join(report.outDir, check.stdoutPath);
}

function checkLine(report: AuditReport, check: CheckResult): string {
  const failure = check.status !== 'passed'
    ? `\n  evidence: ${evidencePath(report, check)}`
    : '';
  return `[${statusLabel(check)}] ${check.id} (${check.durationMs}ms)${check.error ? `: ${check.error}` : ''}${failure}`;
}

function printVerboseFailure(report: AuditReport, check: CheckResult): void {
  try {
    const text = readFileSync(join(report.outDir, check.stderrPath), 'utf8').trimEnd();
    if (!text) return;
    const tail = text.split('\n').slice(-20).join('\n');
    process.stderr.write(`--- ${check.id} stderr (tail) ---\n${tail}\n`);
  } catch {
    // The evidence file may not exist if the check could not start.
  }
}

function summaryJson(report: AuditReport): string {
  return `${JSON.stringify({
    generatedAt: report.generatedAt,
    repoPath: report.repoPath,
    profile: report.profile ?? null,
    git: report.git ?? null,
    overall: report.overall,
    summary: report.summary,
    checks: report.checks.map((check) => ({
      id: check.id,
      title: check.title,
      kind: check.kind,
      required: check.required,
      status: check.status,
      exitCode: check.exitCode,
      durationMs: check.durationMs,
      error: check.error ?? null,
      evidence: evidencePath(report, check),
    })),
    reportPath: join(report.outDir, 'report.json'),
  }, null, 2)}\n`;
}

const MAX_PROGRESS_LINES_PER_CHECK = 200;

async function runCommand(options: CliOptions): Promise<void> {
  const repoPath = resolve(options.repo);
  const configPath = resolve(repoPath, options.config);
  const outDir = resolve(repoPath, options.out);
  const progressLines = new Map<string, number>();

  const report = await runAudit({
    repoPath,
    configPath,
    outDir,
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.progress
      ? {
          onCheckStart: (check, index, total) => {
            process.stderr.write(`[running] ${check.id} (${index + 1}/${total})\n`);
          },
          onCheckEnd: (result, index, total) => {
            process.stderr.write(`[done] ${result.id} ${result.status} ${result.durationMs}ms (${index + 1}/${total})\n`);
          },
          onCheckOutput: (check, stream, line) => {
            const seen = progressLines.get(check.id) ?? 0;
            if (seen >= MAX_PROGRESS_LINES_PER_CHECK) {
              if (seen === MAX_PROGRESS_LINES_PER_CHECK) {
                process.stderr.write(`[${check.id}] ... live output capped; full ${stream} is in the evidence log\n`);
                progressLines.set(check.id, seen + 1);
              }
              return;
            }
            const text = line.length > 2000 ? `${line.slice(0, 2000)}...` : line;
            process.stderr.write(`[${check.id}] ${text}\n`);
            progressLines.set(check.id, seen + 1);
          },
        }
      : {}),
  });

  if (options.json) {
    process.stdout.write(summaryJson(report));
  } else {
    if (!options.quiet) {
      process.stdout.write(`repo: ${report.repoPath}\n`);
      if (report.profile) process.stdout.write(`profile: ${report.profile}\n`);
      if (report.git) {
        const commit = report.git.commit ? report.git.commit.slice(0, 12) : 'unknown';
        process.stdout.write(`git: ${report.git.branch ?? 'detached'} @ ${commit}${report.git.dirty ? ' (dirty)' : ''}\n`);
      }
    }
    const showChecks = !options.quiet && !options.progress;
    for (const check of report.checks) {
      const shouldShow = showChecks || check.status !== 'passed';
      if (shouldShow) process.stdout.write(`${checkLine(report, check)}\n`);
      if (options.verbose && check.status !== 'passed') printVerboseFailure(report, check);
    }
    process.stdout.write(
      `summary: ${report.summary.passed}/${report.summary.total} passed, ` +
        `${report.summary.requiredFailures} required failure(s), ` +
        `${report.summary.optionalFailures} optional failure(s)\n`,
    );
    process.stdout.write(`overall: ${report.overall === 'passed' ? paint(report.overall, 32) : paint(report.overall, 31)}\n`);
    process.stdout.write(`report: ${join(report.outDir, 'report.json')}\n`);
  }
  process.exitCode = report.overall === 'passed' ? 0 : 1;
}

async function initialCheck(repoPath: string): Promise<Record<string, unknown>> {
  let scripts: Record<string, unknown> = {};
  try {
    const pkg = JSON.parse(await readFile(join(repoPath, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    scripts = pkg.scripts ?? {};
  } catch {
    scripts = {};
  }
  const candidates = [
    ['typecheck', 'build'],
    ['build', 'build'],
    ['test', 'test'],
    ['lint', 'check'],
  ] as const;
  for (const [name, kind] of candidates) {
    if (typeof scripts[name] === 'string') {
      return {
        id: name,
        title: `npm run ${name}`,
        kind,
        argv: ['npm', 'run', name],
        timeoutMs: 300000,
      };
    }
  }
  return {
    id: 'git-status',
    title: 'Git working tree status',
    kind: 'check',
    argv: ['git', 'status', '--short'],
    required: false,
    timeoutMs: 30000,
  };
}

async function initConfig(options: CliOptions): Promise<void> {
  const repoPath = resolve(options.repo);
  const configPath = resolve(repoPath, options.config);
  const check = await initialCheck(repoPath);
  const config = {
    version: 1,
    checks: [check],
  };
  try {
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new ConfigError(`config already exists: ${configPath}`);
    throw error;
  }
  process.stdout.write(`created: ${configPath}\n`);
  process.stdout.write(`check: ${String(check.id)} (${(check.argv as string[]).join(' ')})\n`);
  process.stdout.write('next: code-audit validate && code-audit\n');
}

async function validateConfig(options: CliOptions): Promise<void> {
  const configPath = resolve(resolve(options.repo), options.config);
  const config = await loadConfig(configPath);
  const profileNames = Object.keys(config.profiles ?? {});
  process.stdout.write(`config ok: ${config.checks.length} check(s), ${profileNames.length} profile(s)\n`);
  if (profileNames.length > 0) process.stdout.write(`profiles: ${profileNames.join(', ')}\n`);
}

async function listProfiles(options: CliOptions): Promise<void> {
  const configPath = resolve(resolve(options.repo), options.config);
  const config = await loadConfig(configPath);
  const profiles = config.profiles ?? {};
  const names = Object.keys(profiles);
  if (names.length === 0) {
    process.stdout.write('profiles: (none)\n');
    return;
  }
  for (const name of names) {
    const ids = profiles[name] ?? [];
    process.stdout.write(`${name}: ${ids.join(', ')}\n`);
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (options.version) {
    process.stdout.write(`code-audit ${CODE_AUDIT_VERSION}\n`);
    return;
  }
  if (options.command === 'init') {
    await initConfig(options);
    return;
  }
  if (options.command === 'validate') {
    await validateConfig(options);
    return;
  }
  if (options.listProfiles) {
    await listProfiles(options);
    return;
  }
  await runCommand(options);
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    process.stderr.write(`config error: ${error.message}\n`);
  } else {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exitCode = 2;
});
