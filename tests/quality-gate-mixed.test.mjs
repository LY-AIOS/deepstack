import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.join(root, 'fixtures/quality-gate/mixed');

function run(manifest, component = 'backend', category = 'test', extra = [], targetRepo = repo) {
  const result = spawnSync(process.execPath, [
    'scripts/quality-gate.mjs', 'run', targetRepo, '--manifest', path.join(targetRepo, manifest),
    '--component', component, '--category', category, ...extra,
  ], { cwd: root, encoding: 'utf8', shell: false });
  assert.ok(result.stdout.startsWith('{'), result.stderr);
  const payload = JSON.parse(result.stdout);
  payload.exitCode = result.status;
  return payload;
}
test('mixed Python backend command succeeds', () => {
  assert.equal(run('deepstack-quality-gate.json').status, 'PASS');
});
test('mixed Node frontend command succeeds', () => {
  assert.equal(run('deepstack-quality-gate.json', 'frontend').status, 'PASS');
});
test('cross-platform schema-2 node component execution verifies PASS and FAIL', (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-qg-node-'));
  t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: tmpRepo, encoding: 'utf8', shell: false });
    assert.equal(res.status, 0, res.stderr);
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'fixture');
  fs.writeFileSync(path.join(tmpRepo, 'deepstack-quality-gate.json'), JSON.stringify({
    schema: 2,
    components: {
      pass_app: { cwd: '.', allow: { test: { executable: 'node', args: ['-e', 'process.exit(0)'] } } },
      fail_app: { cwd: '.', allow: { test: { executable: 'node', args: ['-e', 'process.exit(1)'] } } },
    },
  }));
  git('add', '.');
  git('commit', '-m', 'seed node schema-2 manifest');
  assert.equal(run('deepstack-quality-gate.json', 'pass_app', 'test', [], tmpRepo).status, 'PASS');
  assert.equal(run('deepstack-quality-gate.json', 'fail_app', 'test', [], tmpRepo).status, 'FAIL');
});
test('unconfigured optional check stays NOT_CONFIGURED', () => {
  assert.equal(run('deepstack-quality-gate.json', 'backend', 'lint').status, 'NOT_CONFIGURED');
});
test('invalid component and dynamic override are rejected', () => {
  const unknown = run('deepstack-quality-gate.json', 'unknown');
  assert.equal(unknown.status, 'REJECTED');
  assert.notEqual(unknown.exitCode, 0);
  assert.equal(unknown.reason, 'unknown-component');
  const override = run('deepstack-quality-gate.json', 'backend', 'test', ['--allow-command', 'npm run danger:write']);
  assert.equal(override.status, 'REJECTED');
  assert.notEqual(override.exitCode, 0);
  assert.equal(override.reason, 'dynamic-command-override-forbidden');
});
test('cwd escape and shell wrappers are rejected', () => {
  const escape = run('deepstack-quality-gate.escape.json');
  assert.equal(escape.status, 'REJECTED');
  assert.equal(escape.reason, 'cwd-escape');
  const shell = run('deepstack-quality-gate.shell.json');
  assert.equal(shell.status, 'REJECTED');
  assert.notEqual(shell.exitCode, 0);
  assert.equal(shell.reason, 'invalid-argv');
  // `env sh -c` is the same shell indirection one wrapper later.
  const envShell = run('deepstack-quality-gate.env.json');
  assert.equal(envShell.status, 'REJECTED');
  assert.equal(envShell.reason, 'invalid-argv');
});
test('an uncommitted package.json script change cannot be authorized by a committed manifest', (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-qg-pkg-'));
  t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: tmpRepo, encoding: 'utf8', shell: false });
    assert.equal(res.status, 0, res.stderr);
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'fixture');
  fs.writeFileSync(path.join(tmpRepo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node pass.js' } }));
  fs.writeFileSync(path.join(tmpRepo, 'pass.js'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(tmpRepo, 'deepstack-quality-gate.json'), JSON.stringify({ schema: 1, allow: { test: 'npm run test' } }));
  git('add', '.');
  git('commit', '-m', 'seed schema-1 package');
  assert.equal(run('deepstack-quality-gate.json', 'backend', 'test', [], tmpRepo).status, 'PASS');
  // Redirect the script through an uncommitted edit (or a pre/post hook): the manifest still matches HEAD.
  fs.writeFileSync(path.join(tmpRepo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node pass.js', pretest: 'node pass.js' } }));
  const result = run('deepstack-quality-gate.json', 'backend', 'test', [], tmpRepo);
  assert.equal(result.status, 'REJECTED');
  assert.equal(result.reason, 'package.json-not-identical-to-committed-HEAD');
});
test('timeout kills the whole process group, not just the direct child', async (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-qg-proc-'));
  t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: tmpRepo, encoding: 'utf8', shell: false });
    assert.equal(res.status, 0, res.stderr);
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'fixture');
  fs.copyFileSync(path.join(repo, 'spawner.mjs'), path.join(tmpRepo, 'spawner.mjs'));
  fs.writeFileSync(path.join(tmpRepo, 'deepstack-quality-gate.json'), JSON.stringify({
    schema: 2, components: { spawner: { cwd: '.', allow: { test: { executable: 'node', args: ['spawner.mjs'] } } } },
  }));
  git('add', '.');
  git('commit', '-m', 'seed spawner');
  const started = Date.now();
  const result = run('deepstack-quality-gate.json', 'spawner', 'test', ['--timeout-ms', '800'], tmpRepo);
  assert.equal(result.status, 'TIMEOUT');
  assert.ok(Date.now() - started < 20_000, `timeout took ${Date.now() - started}ms`);
  const pid = Number(fs.readFileSync(path.join(tmpRepo, 'grandchild.pid'), 'utf8'));
  let alive = true;
  for (let attempt = 0; attempt < 50 && alive; attempt += 1) {
    try {
      process.kill(pid, 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, `grandchild ${pid} survived the group kill`);
});
test('missing runtime cannot be PASS', () => {
  // A configured command that cannot be spawned is an execution FAILURE. It used to report
  // NOT_CONFIGURED, which made "the gate never ran" indistinguishable from "the gate passed"
  // and left the exit code at 0.
  const result = run('deepstack-quality-gate.missing.json');
  assert.equal(result.status, 'FAIL');
  assert.notEqual(result.exitCode, 0);
});
test('timeouts are not PASS', () => {
  const result = run('deepstack-quality-gate.timeout.json', 'backend', 'test', ['--timeout-ms', '100']);
  assert.equal(result.status, 'TIMEOUT');
  assert.notEqual(result.exitCode, 0);
});

test('audit: both schema versions reject invalid timeout and schema 2 clears foreign Git env', (t) => {
  const target=fs.mkdtempSync(path.join(os.tmpdir(),'deepstack-qg-env-'));
  t.after(()=>fs.rmSync(target,{recursive:true,force:true}));
  const git=(...args)=>{const res=spawnSync('git',args,{cwd:target,encoding:'utf8'});assert.equal(res.status,0,res.stderr);};
  git('init');
  fs.writeFileSync(path.join(target,'package.json'),JSON.stringify({scripts:{test:'node -e "process.exit(0)"'}}));
  fs.writeFileSync(path.join(target,'v1.json'),JSON.stringify({schema:1,allow:{test:'npm run test'}}));
  fs.writeFileSync(path.join(target,'v2.json'),JSON.stringify({schema:2,components:{backend:{cwd:'.',allow:{test:{executable:'node',args:['-e','process.exit(process.env.GIT_DIR||process.env.GIT_WORK_TREE?1:0)']}}}}}));
  git('add','.');git('-c','user.name=fixture','-c','user.email=fixture@example.test','commit','-m','seed');
  for(const manifest of ['v1.json','v2.json']){
    for(const value of ['bad','-1','0','3600001']){
      const output=run(manifest,'backend','test',['--timeout-ms',value],target);
      assert.equal(output.status,'REJECTED',JSON.stringify(output));
      assert.equal(output.reason,'invalid-timeout');
    }
  }
  const prior=process.env.GIT_DIR;process.env.GIT_DIR=path.join(target,'foreign','.git');
  try{assert.equal(run('v2.json','backend','test',[],target).status,'PASS');}
  finally{if(prior===undefined)delete process.env.GIT_DIR;else process.env.GIT_DIR=prior;}
});
