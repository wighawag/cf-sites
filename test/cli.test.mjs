// The CLI end to end, against a fake Cloudflare API (a fetch mock loaded with --import)
// and a throwaway git remote. No network, no real credentials.

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync, execFileSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cf-sites.mjs');

// The mock: answers from a small in-memory project, records every request to $MOCK_LOG.
const MOCK = `
import {appendFileSync} from 'node:fs';
const sha = process.env.MOCK_SHA, branch = process.env.MOCK_BRANCH;
let polls = 0;
const project = {
	source: {type: 'github', config: {owner: 'o', repo_name: 'r', preview_deployment_setting: 'none', preview_branch_includes: ['*']}},
	deployment_configs: {preview: {env_vars: {MODE: {type: 'plain_text', value: 'old'}, KEEP: {type: 'secret_text'}}}},
};
globalThis.fetch = async (url, init) => {
	const u = new URL(url);
	const p = u.pathname.replace('/client/v4', '');
	appendFileSync(process.env.MOCK_LOG, JSON.stringify({method: init.method, path: p, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined, auth: init.headers.Authorization}) + '\\n');
	const ok = (result) => new Response(JSON.stringify({success: true, result}), {status: 200});
	if (init.method === 'PATCH') return ok({});
	if (p.endsWith('/pages/projects/site-example-com')) return ok(project);
	if (p.endsWith('/deployments')) {
		polls++;
		if (polls < 2) return ok([]);
		return ok([{id: 'd1', url: 'https://d1.site-example-com.pages.dev', aliases: ['https://alias.site-example-com.pages.dev'], created_on: new Date().toISOString(),
			deployment_trigger: {metadata: {branch, commit_hash: sha}}, latest_stage: polls < 3 ? {name: 'build', status: 'active'} : {name: 'deploy', status: 'success'}}]);
	}
	return new Response(JSON.stringify({success: false, errors: [{code: 0, message: 'unmocked ' + p}]}), {status: 500});
};
const st = globalThis.setTimeout;
globalThis.setTimeout = (f, ms) => st(f, Math.min(ms, 20));
`;

function setup(sitesJson = {sites: [{domain: 'site.example.com', repo: 'o/r', env: {ADDED: 'x'}}]}) {
	const dir = mkdtempSync(join(tmpdir(), 'cf-sites-test-'));
	const git = (cwd, ...a) => execFileSync('git', a, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
	git(dir, 'init', '-q', '--bare', 'origin.git');
	const work = join(dir, 'work');
	execFileSync('git', ['init', '-q', '-b', 'main', work]);
	git(work, 'remote', 'add', 'origin', join(dir, 'origin.git'));
	writeFileSync(join(work, 'sites.json'), JSON.stringify(sitesJson));
	git(work, 'add', '-A');
	git(work, '-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init');
	git(work, 'push', '-q', 'origin', 'main');
	writeFileSync(join(dir, 'mock.mjs'), MOCK);
	const sha = git(work, 'rev-parse', 'HEAD');
	const run = (args, env = {}) => {
		const logFile = join(dir, 'requests.log');
		rmSync(logFile, {force: true});
		const r = spawnSync(process.execPath, ['--import', join(dir, 'mock.mjs'), BIN, ...args], {
			cwd: work,
			encoding: 'utf8',
			env: {PATH: process.env.PATH, ...(process.env.TZ ? {TZ: process.env.TZ} : {}), HOME: dir, MOCK_LOG: logFile, MOCK_SHA: sha, MOCK_BRANCH: `release/${new Date().toLocaleDateString('sv-SE')}`, ...env},
		});
		const requests = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
		return {...r, requests};
	};
	return {dir, work, sha, run, git, cleanup: () => rmSync(dir, {recursive: true, force: true})};
}

test('release --once opens the project for that branch only, then puts it back', () => {
	const t = setup();
	try {
		const r = t.run(['release', '--once'], {CF_API_TOKEN: 'tok', CF_ACCOUNT_ID: 'acc'});
		assert.equal(r.status, 0, r.stdout + r.stderr);
		const patches = r.requests.filter((q) => q.method === 'PATCH');
		assert.equal(patches.length, 3, 'open, close the branches once queued, put the env back once built');
		const [open, close, env] = patches.map((q) => q.body);
		const name = `release/${new Date().toLocaleDateString('sv-SE')}`;
		assert.equal(open.source.config.preview_deployment_setting, 'custom');
		assert.deepEqual(open.source.config.preview_branch_includes, [name]);
		assert.equal(open.deployment_configs.preview.env_vars.ADDED.value, 'x');
		assert.equal(close.source.config.preview_deployment_setting, 'none');
		assert.deepEqual(close.source.config.preview_branch_includes, ['*']);
		assert.equal(close.deployment_configs, undefined);
		// The branches are closed as soon as the build is queued, before it is seen deployed (3rd poll).
		const order = r.requests.map((q) => (q.method === 'PATCH' ? 'patch' : q.path.endsWith('/deployments') ? 'poll' : 'get'));
		const closeAt = order.indexOf('patch', order.indexOf('patch') + 1);
		const polls = order.slice(0, closeAt).filter((x) => x === 'poll').length;
		assert.equal(polls, 2, 'closed right after the poll that first showed the build');
		// ADDED did not exist before: removed. MODE was a plain value: restored.
		assert.equal(env.source, undefined);
		assert.equal(env.deployment_configs.preview.env_vars.ADDED, null);
		assert.deepEqual(env.deployment_configs.preview.env_vars.MODE, {type: 'plain_text', value: 'old'});
		assert.match(r.stdout, /dated {4}https:\/\/alias\.site-example-com\.pages\.dev/);
		assert.equal(t.git(t.work, 'ls-remote', '--heads', 'origin', name).split('\t')[0], t.sha);
		assert.ok(!r.stdout.includes('tok') && !r.stderr.includes('tok'), 'the token is never printed');
	} finally {
		t.cleanup();
	}
});

test('release --once closes the project again when the push fails', () => {
	const t = setup();
	try {
		// ls-remote reads the fetch URL (fine), the push goes to a remote that does not exist.
		t.git(t.work, 'remote', 'set-url', '--push', 'origin', join(t.dir, 'missing.git'));
		const r = t.run(['release', '--once'], {CF_API_TOKEN: 'tok', CF_ACCOUNT_ID: 'acc'});
		assert.equal(r.status, 1);
		assert.match(r.stderr, /git push of release\/.* failed/);
		const patches = r.requests.filter((q) => q.method === 'PATCH');
		assert.equal(patches.length, 3, 'opened, then closed (branches, env)');
		assert.equal(patches[1].body.source.config.preview_deployment_setting, 'none');
	} finally {
		t.cleanup();
	}
});

test('release without --once refuses a site without "releases"', () => {
	const t = setup();
	try {
		const r = t.run(['release'], {CF_API_TOKEN: 'tok', CF_ACCOUNT_ID: 'acc'});
		assert.equal(r.status, 1);
		assert.match(r.stderr, /--once/);
		assert.equal(r.requests.length, 0);
	} finally {
		t.cleanup();
	}
});

test('credentials: CF_API_TOKEN, then the cf-sites file, then CLOUDFLARE_API_TOKEN', () => {
	const t = setup();
	try {
		const file = join(t.dir, '.config', 'cf-sites', '.env.local');
		const authOf = (r) => r.requests[0]?.auth;

		let r = t.run(['versions'], {CLOUDFLARE_API_TOKEN: 'wrangler', CF_ACCOUNT_ID: 'acc'});
		assert.equal(authOf(r), 'Bearer wrangler');

		execFileSync('mkdir', ['-p', dirname(file)]);
		writeFileSync(file, 'CF_API_TOKEN=fromfile\nCF_ACCOUNT_ID=acc\n');
		r = t.run(['versions'], {CLOUDFLARE_API_TOKEN: 'wrangler'});
		assert.equal(authOf(r), 'Bearer fromfile');
		assert.match(r.stderr, /credentials from .*\.env\.local/);

		r = t.run(['versions'], {CF_API_TOKEN: 'env', CF_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 'wrangler'});
		assert.equal(authOf(r), 'Bearer env');
		for (const out of [r.stdout, r.stderr]) assert.ok(!/fromfile|wrangler|Bearer env/.test(out));
	} finally {
		t.cleanup();
	}
});

test('an unknown option is a one-line error, not a stack trace', () => {
	const t = setup();
	try {
		const r = t.run(['--nope']);
		assert.equal(r.status, 1);
		assert.match(r.stderr, /^cf-sites: Unknown option/);
		assert.ok(!r.stderr.includes('    at '));
	} finally {
		t.cleanup();
	}
});
