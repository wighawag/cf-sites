// Pure logic: turn a sites.json plus what was detected in the repo into the
// Cloudflare Pages projects we want, and diff them against what exists.
// No I/O here, so it is all unit-testable.

import {createHash} from 'node:crypto';

export const DEFAULTS = {
	branch: 'main',
	root: '',
	build: 'pnpm build',
	output: 'web/build',
	modeVar: 'MODE',
	previews: false,
	prComments: false,
	dns: true,
	releases: false,
	releasePrefix: 'release/',
};

const PROJECT_NAME_MAX = 58;

/** demo.etherplay.io -> demo; etherplay.io and www.etherplay.io -> production. */
export function modeFromDomain(domain) {
	const labels = domain.toLowerCase().split('.').filter(Boolean);
	if (labels.length <= 2) return 'production';
	if (labels.length === 3 && labels[0] === 'www') return 'production';
	return labels[0];
}

/** demo.etherplay.io -> demo-etherplay-io (a valid, unique Pages project name). */
export function projectNameFromDomain(domain) {
	let name = domain
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
	if (name.length > PROJECT_NAME_MAX) {
		const hash = createHash('sha256').update(domain).digest('hex').slice(0, 6);
		name = `${name.slice(0, PROJECT_NAME_MAX - 7).replace(/-+$/, '')}-${hash}`;
	}
	return name;
}

/** Parse a git remote URL (https, ssh, scp-like) into {type, owner, name}. */
export function parseRemote(url) {
	const m = url
		.trim()
		.match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/]+(.+?)(?:\.git)?\/?$/i);
	if (!m) throw new Error(`cannot parse git remote: ${url}`);
	const host = m[1].toLowerCase();
	const type = host.includes('github') ? 'github' : host.includes('gitlab') ? 'gitlab' : null;
	if (!type) throw new Error(`remote host ${host} is neither GitHub nor GitLab (Cloudflare Pages supports only those)`);
	const parts = m[2].split('/');
	if (parts.length < 2) throw new Error(`cannot find owner/name in remote: ${url}`);
	return {type, owner: parts.slice(0, -1).join('/'), name: parts[parts.length - 1]};
}

/** "owner/name", "github:owner/name", "gitlab:group/name" or a full remote URL. */
export function parseRepoSpec(spec) {
	const m = spec.match(/^(github|gitlab):(.+)$/);
	if (m) {
		const parts = m[2].split('/');
		return {type: m[1], owner: parts.slice(0, -1).join('/'), name: parts[parts.length - 1]};
	}
	if (/^[\w.-]+\/[\w.-]+$/.test(spec)) {
		const [owner, name] = spec.split('/');
		return {type: 'github', owner, name};
	}
	return parseRemote(spec);
}

export function interpolate(value, vars) {
	if (typeof value !== 'string') return value;
	return value.replace(/\{(mode|domain|project)\}/g, (_, k) => vars[k]);
}

/**
 * @param config   the parsed sites.json
 * @param detected {repo, install, pnpmVersion, yarnVersion, nodeVersion} found in the checkout
 */
export function resolveSites(config, detected = {}) {
	if (!config || !Array.isArray(config.sites)) throw new Error('sites.json: "sites" must be an array');
	const defaults = {...DEFAULTS, ...(config.defaults || {})};
	const seen = new Map();

	return config.sites.map((entry, i) => {
		const site = typeof entry === 'string' ? {domain: entry} : {...entry};
		if (!site.domain || typeof site.domain !== 'string') throw new Error(`sites.json: sites[${i}] has no domain`);
		const s = {...defaults, ...site};
		const domain = s.domain.toLowerCase().replace(/\.$/, '');
		const mode = s.mode ?? modeFromDomain(domain);
		const project = s.project ?? projectNameFromDomain(domain);
		if (seen.has(project)) throw new Error(`sites.json: ${domain} and ${seen.get(project)} map to the same project ${project}`);
		seen.set(project, domain);
		const vars = {mode, domain, project};

		const repo = s.repo ? parseRepoSpec(s.repo) : detected.repo;
		if (!repo) throw new Error(`${domain}: no repo (no GitHub/GitLab "origin" remote detected; set "repo")`);

		// install: undefined -> detected from the lockfile; "" -> let Cloudflare install.
		const install = s.install !== undefined ? interpolate(s.install, vars) : detected.install;
		const build = interpolate(s.build, vars);
		const buildCommand = install ? `${install} && ${build}` : build;

		const env = {};
		if (s.modeVar) env[s.modeVar] = mode;
		if (install) env.SKIP_DEPENDENCY_INSTALL = '1';
		if (detected.pnpmVersion) env.PNPM_VERSION = detected.pnpmVersion;
		if (detected.yarnVersion) env.YARN_VERSION = detected.yarnVersion;
		const node = s.node ?? detected.nodeVersion;
		if (node) env.NODE_VERSION = String(node);
		for (const [k, v] of Object.entries({...(defaults.env || {}), ...(site.env || {})})) {
			env[k] = String(interpolate(v, vars));
		}

		const watch = s.watch || {};
		return {
			domain,
			project,
			mode,
			branch: s.branch,
			repo,
			rootDir: interpolate(s.root, vars) || '',
			buildCommand,
			outputDir: interpolate(s.output, vars),
			env,
			secretsFrom: s.secretsFrom ? interpolate(s.secretsFrom, vars) : null,
			previews: !!s.previews,
			releases: !!s.releases,
			releasePrefix: s.releasePrefix,
			prComments: !!s.prComments,
			watchInclude: watch.include ? watch.include.map((p) => interpolate(p, vars)) : undefined,
			watchExclude: watch.exclude ? watch.exclude.map((p) => interpolate(p, vars)) : undefined,
			dns: s.dns !== false,
			modeVar: s.modeVar,
		};
	});
}

/** release/2026-12-13, or release/2026-12-13-2 when that one is taken. */
export function nextReleaseName(prefix, date, taken) {
	let name = `${prefix}${date}`;
	for (let i = 2; taken.has(name); i++) name = `${prefix}${date}-${i}`;
	return name;
}

/** The branch alias Cloudflare gives a preview: release/2026-12-13 -> release-2026-12-13.<project>.pages.dev */
export function branchAliasUrl(branch, project) {
	const label = branch
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 28)
		.replace(/-+$/, '');
	return `https://${label}.${project}.pages.dev`;
}

function plainVars(env) {
	return Object.fromEntries(Object.entries(env).map(([k, value]) => [k, {type: 'plain_text', value}]));
}

/** The full create body for a site (secrets are added by the caller). */
export function desiredProject(site) {
	const config = {
		owner: site.repo.owner,
		repo_name: site.repo.name,
		production_branch: site.branch,
		pr_comments_enabled: site.prComments,
		deployments_enabled: true,
		production_deployments_enabled: true,
		preview_deployment_setting: site.previews ? 'all' : site.releases ? 'custom' : 'none',
	};
	// Dated release branches (release/2026-12-13) build as previews, each at its own alias.
	if (!site.previews && site.releases) config.preview_branch_includes = [`${site.releasePrefix}*`];
	if (site.watchInclude) config.path_includes = site.watchInclude;
	if (site.watchExclude) config.path_excludes = site.watchExclude;

	const deployment_configs = {production: {env_vars: plainVars(site.env)}};
	if (site.previews || site.releases) deployment_configs.preview = {env_vars: plainVars(site.env)};

	return {
		name: site.project,
		production_branch: site.branch,
		build_config: {
			build_command: site.buildCommand,
			destination_dir: site.outputDir,
			root_dir: site.rootDir,
		},
		source: {type: site.repo.type, config},
		deployment_configs,
	};
}

const normDir = (d) => (d || '').replace(/^\/+|\/+$/g, '');
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Compare an existing project with the desired one.
 * Returns {conflict} when the project belongs to another repo, else {changes, patch}.
 * Env vars that exist on the project but not in sites.json are left alone (reported as extra).
 */
export function diffProject(existing, desired) {
	const src = existing.source?.config;
	const want = desired.source.config;
	if (!src || existing.source?.type !== desired.source.type) {
		return {conflict: `project ${desired.name} exists but is not connected to ${desired.source.type} (Direct Upload projects cannot be switched to Git)`};
	}
	if (src.owner?.toLowerCase() !== want.owner.toLowerCase() || src.repo_name?.toLowerCase() !== want.repo_name.toLowerCase()) {
		return {conflict: `project ${desired.name} exists but builds ${src.owner}/${src.repo_name}, not ${want.owner}/${want.repo_name}`};
	}

	const changes = [];
	const patch = {};

	if (existing.production_branch !== desired.production_branch) {
		changes.push(`production branch ${existing.production_branch} -> ${desired.production_branch}`);
		patch.production_branch = desired.production_branch;
	}

	const bc = existing.build_config || {};
	const wbc = desired.build_config;
	const bcChanged =
		(bc.build_command || '') !== wbc.build_command ||
		normDir(bc.destination_dir) !== normDir(wbc.destination_dir) ||
		normDir(bc.root_dir) !== normDir(wbc.root_dir);
	if (bcChanged) {
		if ((bc.build_command || '') !== wbc.build_command) changes.push(`build command "${bc.build_command || ''}" -> "${wbc.build_command}"`);
		if (normDir(bc.destination_dir) !== normDir(wbc.destination_dir)) changes.push(`output dir "${bc.destination_dir || ''}" -> "${wbc.destination_dir}"`);
		if (normDir(bc.root_dir) !== normDir(wbc.root_dir)) changes.push(`root dir "${bc.root_dir || ''}" -> "${wbc.root_dir}"`);
		patch.build_config = {...bc, ...wbc};
	}

	const srcKeys = [
		'production_branch',
		'pr_comments_enabled',
		'production_deployments_enabled',
		'preview_deployment_setting',
		'preview_branch_includes',
		'path_includes',
		'path_excludes',
	];
	const srcChanged = srcKeys.filter((k) => k in want && !same(src[k], want[k]));
	if (srcChanged.length) {
		for (const k of srcChanged) changes.push(`source ${k} ${JSON.stringify(src[k] ?? null)} -> ${JSON.stringify(want[k])}`);
		patch.source = {type: desired.source.type, config: {...src, ...want}};
	}

	const extra = [];
	for (const envName of Object.keys(desired.deployment_configs)) {
		const have = existing.deployment_configs?.[envName]?.env_vars || {};
		const wantVars = desired.deployment_configs[envName].env_vars;
		const changed = {};
		for (const [k, v] of Object.entries(wantVars)) {
			const h = have[k];
			if (!h || h.type !== 'plain_text' || h.value !== v.value) {
				changed[k] = v;
				changes.push(`${envName} env ${k}=${v.value}${h ? (h.type === 'plain_text' ? ` (was ${h.value})` : ' (was a secret)') : ''}`);
			}
		}
		for (const [k, h] of Object.entries(have)) {
			if (!(k in wantVars) && h.type === 'plain_text') extra.push(`${envName}:${k}`);
		}
		if (Object.keys(changed).length) {
			patch.deployment_configs ??= {};
			patch.deployment_configs[envName] = {env_vars: changed};
		}
	}

	return {changes, patch, extra};
}
