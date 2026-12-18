/**
 * memdevEval.ts — SWE-bench Verified eval: Codex with vs without PageHound memory
 *
 * Measures whether PageHound (bridge MCP) improves Codex's ability to resolve
 * real GitHub issues from SWE-bench Verified.
 *
 * WITHOUT memory: codex exec with issue only, no MCP
 * WITH memory:    codex exec with PageHound bridge MCP — repo files indexed,
 *                 Codex can call search_documents / search_memory mid-task
 *
 * Usage:
 *   npx tsx memdevEval.ts --repo=pallets/flask
 *   npx tsx memdevEval.ts --repo=pallets/flask --resume
 *   npx tsx memdevEval.ts --repo=pallets/flask --score
 *   npx tsx memdevEval.ts --repo=pallets/flask --tasks=5
 *   npx tsx memdevEval.ts --repo=pallets/flask --without-memory
 *   npx tsx memdevEval.ts --repo=pallets/flask --with-memory
 */

import path          from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import {
  mkdirSync, writeFileSync, readFileSync, appendFileSync,
  existsSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── CLI args ──────────────────────────────────────────────────────────────────
function getArg(name: string) {
  return process.argv.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
}
function hasFlag(name: string) { return process.argv.includes(`--${name}`); }

const REPO         = getArg('repo');
const MAX_TASKS    = getArg('tasks') ? parseInt(getArg('tasks')!, 10) : undefined;
const RESUME       = hasFlag('resume');
const SCORE_ONLY   = hasFlag('score');
const WITHOUT_ONLY = hasFlag('without-memory');
const WITH_ONLY    = hasFlag('with-memory');
const TIMEOUT_MS   = 10 * 60 * 1000;   // 10 min per task

if (!REPO) {
  console.error('Usage: npx tsx memdevEval.ts --repo=<org/repo> [--tasks=N] [--resume] [--score]');
  process.exit(1);
}

const SLUG        = REPO.replace('/', '__');
const RESULTS_DIR = path.join(__dirname, 'memdev-results', SLUG);
const REPOS_DIR   = path.join(__dirname, 'memdev-repos',   SLUG);
const BRIDGE_CLI  = path.resolve(__dirname, '../bridge/src/index.mjs');

mkdirSync(RESULTS_DIR, { recursive: true });
mkdirSync(REPOS_DIR,   { recursive: true });

const WITHOUT_JSONL = path.join(RESULTS_DIR, 'predictions-without-memory.jsonl');
const WITH_JSONL    = path.join(RESULTS_DIR, 'predictions-with-memory.jsonl');

// ── SWE-bench task type ───────────────────────────────────────────────────────
interface SWETask {
  instance_id:       string;
  repo:              string;
  base_commit:       string;
  problem_statement: string;
  hints_text?:       string;
  patch:             string;
  test_patch:        string;
  FAIL_TO_PASS:      string[];
  PASS_TO_PASS:      string[];
  version?:          string;
}

// ── load tasks from HuggingFace (cached locally) ──────────────────────────────
async function loadTasks(): Promise<SWETask[]> {
  const tasksFile = path.join(REPOS_DIR, 'tasks.json');

  if (!existsSync(tasksFile)) {
    console.log(`Downloading SWE-bench Verified tasks for ${REPO}...`);
    const script = `
import json, urllib.request, sys, os
try:
    import pandas as pd
except ImportError:
    print("ERROR: run: pip install pandas pyarrow", file=sys.stderr); sys.exit(1)

url = 'https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified/resolve/main/data/test-00000-of-00001.parquet'
tmp = '/tmp/swebench_verified.parquet'
if not os.path.exists(tmp):
    print('  fetching parquet...', flush=True)
    urllib.request.urlretrieve(url, tmp)
df = pd.read_parquet(tmp)
tasks = df[df['repo'] == '${REPO}'].to_dict('records')
for t in tasks:
    for k in ['FAIL_TO_PASS', 'PASS_TO_PASS']:
        if isinstance(t.get(k), str):
            t[k] = json.loads(t[k])
with open('${tasksFile}', 'w') as f:
    json.dump(tasks, f, indent=2)
print(f'Saved {len(tasks)} tasks')
`;
    const r = spawnSync('python3.11', ['-c', script], { stdio: 'inherit' });
    if (r.status !== 0) { console.error('Failed to download tasks'); process.exit(1); }
  }

  const tasks: SWETask[] = JSON.parse(readFileSync(tasksFile, 'utf8'));
  return MAX_TASKS ? tasks.slice(0, MAX_TASKS) : tasks;
}

// ── load completed instance ids ───────────────────────────────────────────────
function loadCompleted(jsonlPath: string): Set<string> {
  const done = new Set<string>();
  if (!existsSync(jsonlPath)) return done;
  for (const line of readFileSync(jsonlPath, 'utf8').split('\n').filter(Boolean)) {
    try {
      const { instance_id, model_patch } = JSON.parse(line);
      // Only skip if patch is non-empty — empty patches mean Codex timed out and should be retried
      if (instance_id && model_patch && model_patch.trim()) done.add(instance_id);
    } catch { /* skip */ }
  }
  return done;
}

// ── clone repo at base commit ─────────────────────────────────────────────────
function cloneAtCommit(task: SWETask, destDir: string): void {
  if (existsSync(path.join(destDir, '.git'))) {
    spawnSync('git', ['-C', destDir, 'checkout', '--', '.'], { stdio: 'pipe' });
    spawnSync('git', ['-C', destDir, 'checkout', task.base_commit], { stdio: 'pipe' });
    return;
  }
  console.log(`    Cloning ${task.repo}...`);
  spawnSync('git', ['clone', `https://github.com/${task.repo}.git`, destDir], { stdio: 'pipe' });
  spawnSync('git', ['-C', destDir, 'checkout', task.base_commit], { stdio: 'pipe' });
}

// ── AGENTS.md injected into the workspace ────────────────────────────────────
function agentsMd(task: SWETask, withMemory: boolean): string {
  if (withMemory) {
    return `# SWE-bench Task: ${task.instance_id}

You are fixing a bug in ${task.repo}. You have PageHound MCP tools available.

## PageHound memory tools available
You have a persistent memory MCP server connected with tools for searching documents,
storing and retrieving memories, and managing project context. Use these tools freely
before coding (to find relevant context) and after fixing (to store your approach).

## Instructions
1. Use PageHound tools to find relevant context before coding
2. Make the minimal code change that fixes the issue
3. Store your fix approach in memory after solving
4. Do not add tests or unrelated changes

## Task
${task.problem_statement}
${task.hints_text ? `\n## Hints\n${task.hints_text}` : ''}
`;
  }

  return `# SWE-bench Task: ${task.instance_id}

You are fixing a bug in ${task.repo}.

## Instructions
1. Read the relevant source files to understand the issue
2. Make the minimal code change that fixes the problem
3. Do not add tests or unrelated changes

## Task
${task.problem_statement}
${task.hints_text ? `\n## Hints\n${task.hints_text}` : ''}
`;
}

// ── run Codex on a single task ────────────────────────────────────────────────
async function runCodex(
  repoDir: string,
  agentsContent: string,
  withMemory: boolean,
  dataDir: string,
): Promise<{ patch: string; timedOut: boolean; toolCalls: { ts: string; tool: string; args: Record<string, unknown> }[] }> {
  // Write AGENTS.md into the workspace
  writeFileSync(path.join(repoDir, 'AGENTS.md'), agentsContent);

  const outFile = path.join(tmpdir(), `memdev-out-${Date.now()}.txt`);
  const logFile = '/tmp/pagehound-tool-calls.jsonl';
  // Clear log from previous task
  try { writeFileSync(logFile, ''); } catch { /* ok */ }
  const prompt  = 'Fix the bug described in AGENTS.md. Make the minimal code change required. Do not add tests.';

  const args = [
    'exec',
    '--approve-for-me',
    '--skip-git-repo-check',
    '--model', 'gpt-6.2-sol',
    '-C', repoDir,
    '-o', outFile,
  ];


  args.push(prompt);

  return new Promise(resolve => {
    let timedOut = false;

    const spawnEnv = { ...process.env };
    if (withMemory) spawnEnv.PAGEHOUND_DATA_DIR = dataDir;

    const proc = spawn('codex', args, {
      cwd:   repoDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env:   spawnEnv,
    });

    proc.stdout.on('data', () => { /* suppress */ });
    proc.stderr.on('data', () => { /* suppress */ });

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, TIMEOUT_MS);

    proc.on('close', () => {
      clearTimeout(timer);
      try { rmSync(outFile); } catch { /* ok */ }

      // Capture what Codex changed as a git patch
      const diff = spawnSync('git', ['-C', repoDir, 'diff'], { encoding: 'utf8' });
      const patch = diff.stdout?.trim() ?? '';

      // Read tool call log
      const toolCalls: { ts: string; tool: string; args: Record<string, unknown> }[] = [];
      if (existsSync(logFile)) {
        for (const line of readFileSync(logFile, 'utf8').split('\n').filter(Boolean)) {
          try { toolCalls.push(JSON.parse(line)); } catch { /* skip */ }
        }
        try { rmSync(logFile); } catch { /* ok */ }
      }

      // Reset repo for next run
      spawnSync('git', ['-C', repoDir, 'checkout', '--', '.'], { stdio: 'pipe' });

      resolve({ patch, timedOut, toolCalls });
    });

    proc.on('error', () => resolve({ patch: '', timedOut: false }));
  });
}

// ── index repo files into PageHound (with-memory setup) ──────────────────────
async function indexRepoForMemory(repoDir: string, dataDir: string): Promise<void> {
  // Import bridge handlers and index key source files
  try {
    const { createHandlers } = await import('../bridge/src/nodeHandlers.mjs' as string) as {
      createHandlers: (dir: string) => Promise<(tool: string, args: Record<string, unknown>, agent: string) => Promise<unknown>>;
    };
    const dispatch = await createHandlers(dataDir);

    // Find Python source files (SWE-bench repos are mostly Python)
    const findResult = spawnSync('find', [repoDir, '-name', '*.py', '-not', '-path', '*/.*', '-not', '-path', '*/node_modules/*'], {
      encoding: 'utf8',
    });
    const pyFiles = (findResult.stdout ?? '').split('\n').filter(Boolean).slice(0, 50);

    // Store each file as a memory snippet for search
    for (const f of pyFiles.slice(0, 20)) {
      try {
        const content = readFileSync(f, 'utf8');
        if (content.length < 100 || content.length > 50_000) continue;
        const relPath = f.replace(repoDir + '/', '');
        await dispatch('store_memory', {
          text: `File: ${relPath}\n\n${content.slice(0, 2000)}`,
          type: 'architecture',
          tags: ['codebase', relPath.split('/')[0]],
        }, 'memdev-eval');
      } catch { /* skip */ }
    }
  } catch { /* bridge not available, skip */ }
}

// ── run eval for one mode ─────────────────────────────────────────────────────
async function runEval(tasks: SWETask[], withMemory: boolean): Promise<void> {
  const label   = withMemory ? 'with-memory' : 'without-memory';
  const outFile = withMemory ? WITH_JSONL : WITHOUT_JSONL;
  const done    = RESUME ? loadCompleted(outFile) : new Set<string>();

  if (RESUME && done.size > 0) console.log(`  Resuming: ${done.size} already done`);

  let completed = done.size;

  for (const task of tasks) {
    if (done.has(task.instance_id)) { process.stdout.write('.'); continue; }

    const repoDir = path.join(REPOS_DIR, task.instance_id.replace(/[^a-z0-9_.-]/gi, '_'));
    const dataDir = path.join(REPOS_DIR, `pagehound-${task.instance_id}`);
    mkdirSync(repoDir,  { recursive: true });
    mkdirSync(dataDir,  { recursive: true });

    console.log(`\n  [${label}] ${task.instance_id}`);

    try {
      cloneAtCommit(task, repoDir);

      if (withMemory) {
        process.stdout.write('    Indexing repo...');
        await indexRepoForMemory(repoDir, dataDir);
        console.log(' done');
      }

      process.stdout.write('    Running codex...');
      const { patch, timedOut, toolCalls } = await runCodex(
        repoDir,
        agentsMd(task, withMemory),
        withMemory,
        dataDir,
      );

      if (timedOut) console.log(' TIMEOUT');
      else          console.log(` done (${patch.split('\n').length} diff lines)`);

      if (withMemory && toolCalls.length > 0) {
        const counts: Record<string, number> = {};
        for (const c of toolCalls) counts[c.tool] = (counts[c.tool] ?? 0) + 1;
        console.log(`    Tools used: ${Object.entries(counts).map(([t, n]) => `${t}×${n}`).join(', ')}`);
      } else if (withMemory) {
        console.log('    Tools used: none');
      }

      appendFileSync(outFile, JSON.stringify({
        instance_id:        task.instance_id,
        model_patch:        patch,
        model_name_or_path: `pagehound-${label}`,
        tool_calls:         toolCalls,
      }) + '\n');

      completed++;
      console.log(`    ${completed}/${tasks.length} done`);
    } catch (err) {
      console.error(`    ERROR: ${err}`);
      appendFileSync(outFile, JSON.stringify({
        instance_id:        task.instance_id,
        model_patch:        '',
        model_name_or_path: `pagehound-${label}`,
        tool_calls:         [],
      }) + '\n');
    }
  }

  console.log(`\n  ${label}: ${completed}/${tasks.length} predictions → ${outFile}`);
}

// ── score using SWE-bench Python harness ─────────────────────────────────────
async function score(_tasks: SWETask[]): Promise<void> {
  console.log('\n=== Scoring ===');

  for (const mode of ['without-memory', 'with-memory'] as const) {
    const jsonl = mode === 'without-memory' ? WITHOUT_JSONL : WITH_JSONL;
    if (!existsSync(jsonl)) { console.log(`  Skipping ${mode} — no predictions`); continue; }

    const runId      = `pagehound-${mode}-${SLUG}`;
    const logsDir    = path.join(RESULTS_DIR, `logs-${mode}`);
    mkdirSync(logsDir, { recursive: true });

    console.log(`  Running SWE-bench harness for ${mode}...`);

    const result = spawnSync('python3.11', [
      '-m', 'swebench.harness.run_evaluation',
      '--dataset_name',     'princeton-nlp/SWE-bench_Verified',
      '--predictions_path', jsonl,
      '--max_workers',      '1',
      '--run_id',           runId,
    ], {
      stdio:    'inherit',
      cwd:      RESULTS_DIR,
      timeout:  60 * 60 * 1000,  // 1 hour
      encoding: 'utf8',
    });

    // v2 writes to <model_name_or_path>.<run_id>.json
    const modelName  = `pagehound-${mode}`;
    const harnessOut = path.join(RESULTS_DIR, `${modelName}.${runId}.json`);
    const outFile    = existsSync(harnessOut) ? harnessOut : null;

    if (!outFile) {
      console.log(`  Could not find harness output (exit ${result.status})`);
      continue;
    }

    const raw      = JSON.parse(readFileSync(outFile, 'utf8'));
    const resolved = raw.resolved_instances as number;
    const total    = raw.submitted_instances as number;
    const pct      = total ? (resolved / total * 100).toFixed(1) : '0.0';

    const summary = {
      model_name_or_path:  `pagehound-${mode}`,
      submitted_instances: total,
      resolved_instances:  resolved,
      resolved_ids:        raw.resolved_ids   ?? [],
      unresolved_ids:      raw.unresolved_ids ?? [],
    };
    const summaryFile = path.join(RESULTS_DIR, `score-${mode}.json`);
    writeFileSync(summaryFile, JSON.stringify(summary, null, 2));
    console.log(`  ${mode}: ${resolved}/${total} resolved (${pct}%) → ${summaryFile}\n`);
  }
}

// ── main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log(`\n=== MemDev Eval: ${REPO} ===`);
  if (RESUME)    console.log('  Mode: resume');
  if (MAX_TASKS) console.log(`  Tasks: first ${MAX_TASKS}`);

  const tasks = await loadTasks();
  console.log(`  Loaded ${tasks.length} tasks\n`);

  if (SCORE_ONLY) { await score(tasks); return; }

  if (!WITH_ONLY) {
    console.log('── Without memory ──');
    await runEval(tasks, false);
  }

  if (!WITHOUT_ONLY) {
    console.log('\n── With memory ──');
    await runEval(tasks, true);
  }

  console.log('\nEval complete. Run with --score to score patches.');
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
