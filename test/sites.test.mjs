import {test} from 'node:test';
import assert from 'node:assert/strict';
import {modeFromDomain, projectNameFromDomain, parseRemote, parseRepoSpec, resolveSites, desiredProject, diffProject} from '../src/sites.mjs';

const detected = {
	repo: {type: 'github', owner: 'wighawag', name: 'jolly-roger'},
	install: 'pnpm install --frozen-lockfile',
	pnpmVersion: '10.12.1',
};

test('mode comes from the first subdomain label', () => {
	assert.equal(modeFromDomain('demo.etherplay.io'), 'demo');
	assert.equal(modeFromDomain('etherplay.io'), 'production');
	assert.equal(modeFromDomain('www.etherplay.io'), 'production');
	assert.equal(modeFromDomain('a.b.etherplay.io'), 'a');
});

test('project name is the domain with hyphens, capped at 58 chars', () => {
	assert.equal(projectNameFromDomain('demo.etherplay.io'), 'demo-etherplay-io');
	const long = projectNameFromDomain(`${'x'.repeat(60)}.example.com`);
	assert.ok(long.length <= 58);
	assert.match(long, /-[0-9a-f]{6}$/);
});

test('git remotes in every common shape', () => {
	const want = {type: 'github', owner: 'wighawag', name: 'jolly-roger'};
	assert.deepEqual(parseRemote('git@github.com:wighawag/jolly-roger.git'), want);
	assert.deepEqual(parseRemote('https://github.com/wighawag/jolly-roger'), want);
	assert.deepEqual(parseRemote('https://github.com/wighawag/jolly-roger.git/'), want);
	assert.deepEqual(parseRemote('ssh://git@github.com/wighawag/jolly-roger.git'), want);
	assert.deepEqual(parseRemote('https://user:tok@github.com/wighawag/jolly-roger.git'), want);
	assert.deepEqual(parseRemote('git@gitlab.com:group/sub/proj.git'), {type: 'gitlab', owner: 'group/sub', name: 'proj'});
	assert.throws(() => parseRemote('git@codeberg.org:a/b.git'));
	assert.deepEqual(parseRepoSpec('wighawag/jolly-roger'), want);
});

test('a bare domain string gets all the defaults', () => {
	const [s] = resolveSites({sites: ['demo.etherplay.io']}, detected);
	assert.equal(s.project, 'demo-etherplay-io');
	assert.equal(s.branch, 'main');
	assert.equal(s.buildCommand, 'pnpm install --frozen-lockfile && pnpm build');
	assert.equal(s.outputDir, 'web/build');
	assert.deepEqual(s.env, {MODE: 'demo', SKIP_DEPENDENCY_INSTALL: '1', PNPM_VERSION: '10.12.1'});
});

test('defaults and per-site overrides merge, placeholders expand', () => {
	const sites = resolveSites(
		{
			defaults: {output: 'web/build', env: {PUBLIC_SITE: '{domain}', A: 1}, secretsFrom: 'web/.env.{mode}.local'},
			sites: [{domain: 'etherplay.io', mode: 'prod', env: {A: '2'}}, {domain: 'beta.etherplay.io', install: ''}],
		},
		detected,
	);
	assert.equal(sites[0].mode, 'prod');
	assert.equal(sites[0].env.A, '2');
	assert.equal(sites[0].env.PUBLIC_SITE, 'etherplay.io');
	assert.equal(sites[0].secretsFrom, 'web/.env.prod.local');
	assert.equal(sites[1].buildCommand, 'pnpm build');
	assert.equal(sites[1].env.SKIP_DEPENDENCY_INSTALL, undefined);
});

test('two domains mapping to one project is an error', () => {
	assert.throws(() => resolveSites({sites: ['a.b.io', {domain: 'x.io', project: 'a-b-io'}]}, detected), /same project/);
});

test('diff: identical project has no changes', () => {
	const [s] = resolveSites({sites: ['demo.etherplay.io']}, detected);
	const d = desiredProject(s);
	const existing = JSON.parse(JSON.stringify(d));
	existing.build_config.root_dir = '/';
	existing.deployment_configs.production.env_vars.OTHER = {type: 'plain_text', value: 'x'};
	const r = diffProject(existing, d);
	assert.deepEqual(r.changes, []);
	assert.deepEqual(r.patch, {});
	assert.deepEqual(r.extra, ['production:OTHER']);
});

test('diff: changed build and env produce a minimal patch', () => {
	const [s] = resolveSites({sites: ['demo.etherplay.io']}, detected);
	const d = desiredProject(s);
	const existing = JSON.parse(JSON.stringify(d));
	existing.build_config.build_command = 'npm run build';
	existing.deployment_configs.production.env_vars.MODE = {type: 'plain_text', value: 'old'};
	existing.source.config.preview_deployment_setting = 'all';
	const r = diffProject(existing, d);
	assert.equal(r.changes.length, 3);
	assert.equal(r.patch.build_config.build_command, s.buildCommand);
	assert.deepEqual(Object.keys(r.patch.deployment_configs.production.env_vars), ['MODE']);
	assert.equal(r.patch.source.config.preview_deployment_setting, 'none');
});

test('diff: refuses a project built from another repo or by direct upload', () => {
	const [s] = resolveSites({sites: ['demo.etherplay.io']}, detected);
	const d = desiredProject(s);
	const other = JSON.parse(JSON.stringify(d));
	other.source.config.repo_name = 'something-else';
	assert.match(diffProject(other, d).conflict, /something-else/);
	assert.match(diffProject({name: d.name}, d).conflict, /Direct Upload/);
});

test('release names: dated, suffixed when taken', async () => {
	const {nextReleaseName, branchAliasUrl} = await import('../src/sites.mjs');
	assert.equal(nextReleaseName('release/', '2026-12-13', new Set()), 'release/2026-12-13');
	assert.equal(nextReleaseName('release/', '2026-12-13', new Set(['release/2026-12-13', 'release/2026-12-13-2'])), 'release/2026-12-13-3');
	assert.equal(branchAliasUrl('release/2026-12-13', 'demo-conquest-game'), 'https://release-2026-12-13.demo-conquest-game.pages.dev');
});

test('releases: true builds release/* as previews, with the same env', () => {
	const [s] = resolveSites({sites: [{domain: 'demo.etherplay.io', releases: true}]}, detected);
	const d = desiredProject(s);
	assert.equal(d.source.config.preview_deployment_setting, 'custom');
	assert.deepEqual(d.source.config.preview_branch_includes, ['release/*']);
	assert.deepEqual(d.deployment_configs.preview, d.deployment_configs.production);
	const [plain] = resolveSites({sites: ['demo.etherplay.io']}, detected);
	assert.equal(desiredProject(plain).deployment_configs.preview, undefined);
	assert.equal(desiredProject(plain).source.config.preview_branch_includes, undefined);
});
