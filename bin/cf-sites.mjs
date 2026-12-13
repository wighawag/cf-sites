#!/usr/bin/env node
// cf-sites: declare Cloudflare Pages sites in a repo's sites.json, sync them with one command.

import {parseArgs, parseEnv} from 'node:util';
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join, resolve} from 'node:path';
import {homedir} from 'node:os';
import {resolveSites, desiredProject, diffProject, parseRemote, DEFAULTS, nextReleaseName, branchAliasUrl} from '../src/sites.mjs';
import {createClient} from '../src/cloudflare.mjs';

const HELP = `cf-sites: Cloudflare Pages sites from a sites.json, deployed on every push

Usage:
  cf-sites list                    show the resolved sites (no API calls)
  cf-sites plan  [domain...]       show what sync would change (read-only)
  cf-sites sync  [domain...]       create/update projects, attach domains, set DNS
  cf-sites add   <domain>          add a domain to sites.json, then sync it
  cf-sites deploy [domain...]      trigger a build of each site's branch now
  cf-sites status [domain...]      latest build stage, live deployment, domain status
  cf-sites logs   [domain]         the latest build's log
  cf-sites versions [domain...]    every kept build: date, branch, commit, its own URL
  cf-sites wait   [domain...]      after a push: wait for the build of origin/<branch> (or --ref)
                                   and print its own URL
  cf-sites release [domain...]     push HEAD as release/<today> (sites with "releases": true),
                                   wait for the builds, print each dated URL

Options:
  -c, --config <file>   sites.json path (default: <git root>/sites.json)
      --mode <mode>     with add: set the mode instead of deriving it from the subdomain
      --no-sync         with add: only edit sites.json
      --push-secrets    re-push secrets from secretsFrom even if already set
      --no-deploy       do not start the first build of a newly created project
      --force-dns       replace existing A/AAAA/CNAME records for the domain
      --env-file <f>    load CF_API_TOKEN / CF_ACCOUNT_ID from this file
      --wait            with deploy: wait for the builds and print their URLs
      --name <name>     with release: the branch name (default <releasePrefix><YYYY-MM-DD>)
      --ref <rev>       with release: the commit to release (default HEAD)
      --once            with release: also release sites without "releases": true, opening
                        their project for this one branch and closing it again after
  -n, --limit <n>       with versions: how many builds per site (default 10)
  -h, --help

Credentials come from the environment (CF_API_TOKEN, CF_ACCOUNT_ID, or their
CLOUDFLARE_* names), else from --env-file, $CF_SITES_ENV_FILE or
~/.config/cf-sites/.env.local. The token and secrets are never printed.`;

let parsed;
try {
	parsed = parseArgs({
	allowPositionals: true,
	options: {
		config: {type: 'string', short: 'c'},
		mode: {type: 'string'},
		'no-sync': {type: 'boolean'},
		'push-secrets': {type: 'boolean'},
		'no-deploy': {type: 'boolean'},
		'force-dns': {type: 'boolean'},
		'env-file': {type: 'string'},
		wait: {type: 'boolean'},
		once: {type: 'boolean'},
		name: {type: 'string'},
		ref: {type: 'string'},
		limit: {type: 'string', short: 'n'},
		help: {type: 'boolean', short: 'h'},
	},
	});
} catch (e) {
	console.error(`cf-sites: ${e.message} (see cf-sites --help)`);
	process.exit(1);
}
const {values: opts, positionals} = parsed;

const log = (...a) => console.log(...a);

function git(dir, ...args) {
	try {
		return execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
	} catch {
		return null;
	}
}

function readJson(file) {
	try {
		return JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		return null;
	}
}

/** What we can learn from the checkout: repo, install command, package manager version. */
function detect(top, rootRel) {
	const remote = git(top, 'remote', 'get-url', 'origin');
	let repo = null;
	if (remote) {
		try {
			repo = parseRemote(remote);
		} catch {}
	}
	const dirs = [...new Set([join(top, rootRel || ''), top])];
	let pnpmVersion, yarnVersion, yarnMajor;
	for (const d of dirs) {
		const pm = readJson(join(d, 'package.json'))?.packageManager;
		const m = typeof pm === 'string' && pm.match(/^(pnpm|yarn)@([^+]+)/);
		if (m) {
			if (m[1] === 'pnpm') pnpmVersion = m[2];
			else {
				yarnVersion = m[2];
				yarnMajor = parseInt(m[2], 10);
			}
			break;
		}
	}
	let install = null;
	for (const d of dirs) {
		if (existsSync(join(d, 'pnpm-lock.yaml'))) install = 'pnpm install --frozen-lockfile';
		else if (existsSync(join(d, 'package-lock.json'))) install = 'npm ci';
		else if (existsSync(join(d, 'yarn.lock'))) install = yarnMajor === 1 ? 'yarn install --frozen-lockfile' : 'yarn install --immutable';
		else if (existsSync(join(d, 'bun.lock')) || existsSync(join(d, 'bun.lockb'))) install = 'bun install --frozen-lockfile';
		if (install) break;
	}
	// Cloudflare reads .nvmrc / .node-version itself; otherwise take the major of engines.node.
	let nodeVersion;
	if (!dirs.some((d) => existsSync(join(d, '.nvmrc')) || existsSync(join(d, '.node-version')))) {
		for (const d of dirs) {
			const range = readJson(join(d, 'package.json'))?.engines?.node;
			const m = typeof range === 'string' && range.match(/(\d+)/);
			if (m) {
				nodeVersion = m[1];
				break;
			}
		}
	}
	return {repo, install, pnpmVersion, yarnVersion, nodeVersion};
}

function locateConfig() {
	if (opts.config) return resolve(opts.config);
	const top = git(process.cwd(), 'rev-parse', '--show-toplevel') || process.cwd();
	return join(top, 'sites.json');
}

function load(configPath, {allowMissing = false} = {}) {
	let config;
	if (existsSync(configPath)) {
		try {
			config = JSON.parse(readFileSync(configPath, 'utf8'));
		} catch (e) {
			throw new Error(`${configPath}: ${e.message}`);
		}
	} else if (allowMissing) {
		config = {sites: []};
	} else {
		throw new Error(`no ${configPath} (create one, or run: cf-sites add <domain>)`);
	}
	const top = git(resolve(configPath, '..'), 'rev-parse', '--show-toplevel') || resolve(configPath, '..');
	const detected = detect(top, config.defaults?.root ?? DEFAULTS.root);
	return {config, top, detected};
}

function pick(sites, domains) {
	if (!domains.length) return sites;
	const wanted = new Set(domains.map((d) => d.toLowerCase()));
	const picked = sites.filter((s) => wanted.has(s.domain) || wanted.has(s.project));
	const missing = [...wanted].filter((d) => !picked.some((s) => s.domain === d || s.project === d));
	if (missing.length) throw new Error(`not in sites.json: ${missing.join(', ')}`);
	return picked;
}

/**
 * Credentials, first match wins: CF_API_TOKEN in the environment, then the first
 * existing file of --env-file, $CF_SITES_ENV_FILE, ~/.config/cf-sites/.env.local,
 * and only then the generic CLOUDFLARE_API_TOKEN (often wrangler's, possibly
 * for another account). The account id follows the token's source.
 */
function client() {
	if (opts['env-file'] && !existsSync(opts['env-file'])) throw new Error(`--env-file ${opts['env-file']} does not exist`);
	const env = process.env;
	let token = env.CF_API_TOKEN;
	let accountId = env.CF_ACCOUNT_ID;
	let source = 'CF_API_TOKEN';
	if (!token) {
		const files = [opts['env-file'], env.CF_SITES_ENV_FILE, join(homedir(), '.config/cf-sites/.env.local')];
		const file = files.find((f) => f && existsSync(f));
		if (file) {
			const vars = parseEnv(readFileSync(file, 'utf8'));
			token = vars.CF_API_TOKEN || vars.CLOUDFLARE_API_TOKEN;
			accountId = vars.CF_ACCOUNT_ID || vars.CLOUDFLARE_ACCOUNT_ID || accountId;
			source = file;
			if (!token) throw new Error(`${file} has no CF_API_TOKEN`);
		}
	}
	if (!token && env.CLOUDFLARE_API_TOKEN) {
		token = env.CLOUDFLARE_API_TOKEN;
		accountId = accountId || env.CLOUDFLARE_ACCOUNT_ID;
		source = 'CLOUDFLARE_API_TOKEN';
	}
	if (token) console.error(`(credentials from ${source})`);
	return createClient({token, accountId});
}

/** Secrets from the site's secretsFrom file. Only their count is ever printed. */
function readSecrets(site, top) {
	if (!site.secretsFrom) return {};
	const file = resolve(top, site.secretsFrom);
	if (!existsSync(file)) throw new Error(`secretsFrom file not found: ${site.secretsFrom}`);
	return parseEnv(readFileSync(file, 'utf8'));
}

async function ensureDns(cf, site, apply) {
	const target = `${site.project}.pages.dev`;
	let zone;
	try {
		zone = await cf.findZone(site.domain);
	} catch (e) {
		log(`  ! DNS: cannot read zones (${e.message}). Give the token Zone:Read + DNS:Edit, or create CNAME ${site.domain} -> ${target} yourself`);
		return;
	}
	if (!zone) {
		log(`  ! DNS: no zone for ${site.domain} in this account: create CNAME ${site.domain} -> ${target} at your DNS provider`);
		return;
	}
	const records = (await cf.listDns(zone.id, site.domain)).filter((r) => ['A', 'AAAA', 'CNAME'].includes(r.type));
	if (records.some((r) => r.type === 'CNAME' && r.content.toLowerCase() === target)) {
		log(`  = DNS CNAME -> ${target}`);
		return;
	}
	const record = {type: 'CNAME', name: site.domain, content: target, proxied: true, ttl: 1, comment: 'cf-sites'};
	if (records.length === 0) {
		log(`  + DNS CNAME ${site.domain} -> ${target} (proxied)`);
		if (apply) await cf.createDns(zone.id, record);
		return;
	}
	const desc = records.map((r) => `${r.type} ${r.content}`).join(', ');
	if (!opts['force-dns']) {
		log(`  ! DNS: ${site.domain} already has ${desc}; left alone (use --force-dns to point it at Pages)`);
		return;
	}
	log(`  ~ DNS replace ${desc} with CNAME -> ${target}`);
	if (apply) {
		for (const r of records) await cf.deleteDns(zone.id, r.id);
		await cf.createDns(zone.id, record);
	}
}

async function syncSite(cf, site, top, apply) {
	log(`\n${site.domain}  [${site.project}, ${site.modeVar}=${site.mode}, ${site.repo.owner}/${site.repo.name}@${site.branch}]`);
	const desired = desiredProject(site);
	const secrets = readSecrets(site, top);
	const secretCount = Object.keys(secrets).length;

	let project = await cf.getProject(site.project);
	let created = false;
	if (!project) {
		log(`  + create project (build: ${site.buildCommand} -> ${site.outputDir})`);
		if (secretCount) log(`  + ${secretCount} secret(s) from ${site.secretsFrom}`);
		if (apply) {
			for (const [k, value] of Object.entries(secrets)) {
				for (const cfg of Object.values(desired.deployment_configs)) cfg.env_vars[k] = {type: 'secret_text', value};
			}
			try {
				project = await cf.createProject(desired);
			} catch (e) {
				throw new Error(`${e.message}\n    (is the Cloudflare Pages app installed on ${site.repo.owner}? Connect it once in the dashboard: Workers & Pages > Create > Pages > Connect to Git)`);
			}
			created = true;
		}
	} else {
		const {conflict, changes, patch, extra} = diffProject(project, desired);
		if (conflict) throw new Error(conflict);
		for (const envName of Object.keys(desired.deployment_configs)) {
			const have = project.deployment_configs?.[envName]?.env_vars || {};
			const toPush = Object.keys(secrets).filter((k) => opts['push-secrets'] || !have[k]);
			if (!toPush.length) continue;
			patch.deployment_configs ??= {};
			patch.deployment_configs[envName] ??= {env_vars: {}};
			for (const k of toPush) patch.deployment_configs[envName].env_vars[k] = {type: 'secret_text', value: secrets[k]};
			changes.push(`${envName}: set ${toPush.length} secret(s) from ${site.secretsFrom}`);
		}
		if (!changes.length) log('  = project up to date');
		for (const c of changes) log(`  ~ ${c}`);
		if (extra.length) log(`  . env vars not in sites.json (left alone): ${extra.join(', ')}`);
		if (apply && changes.length) await cf.updateProject(site.project, patch);
	}

	if (project) {
		const domains = await cf.listDomains(site.project);
		const d = domains.find((x) => x.name === site.domain);
		if (d) {
			log(`  = domain ${site.domain} (${d.status})`);
		} else {
			log(`  + attach domain ${site.domain}`);
			if (apply) {
				const added = await cf.addDomain(site.project, site.domain);
				log(`    status: ${added.status}`);
			}
		}
	} else {
		log(`  + attach domain ${site.domain}`);
	}

	if (site.dns) await ensureDns(cf, site, apply);

	if (created && !opts['no-deploy']) {
		await cf.deployBranch(site.project, site.branch);
		log(`  > first build of ${site.branch} started`);
	}
	log(`  https://${site.project}.pages.dev`);
}

const FINAL = new Set(['success', 'failure', 'canceled', 'skipped']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const when = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') : '?');

function describe(d) {
	const m = d.deployment_trigger?.metadata || {};
	const stage = d.latest_stage || {};
	const state = stage.status === 'success' && stage.name === 'deploy' ? 'deployed' : `${stage.name} ${stage.status}`;
	// Finished: the deploy stage ended, or an earlier stage ended without success (failure, canceled, skipped).
	const done = FINAL.has(stage.status) && (stage.name === 'deploy' || stage.status !== 'success');
	return {branch: m.branch || '?', commit: (m.commit_hash || '?').slice(0, 8), state, done};
}

/**
 * Wait for the deployment of `branch` at `commit` (any commit if omitted) newer than `since`.
 * `onSeen(d)` runs once, as soon as the deployment exists. A transient API error is retried.
 */
async function waitFor(cf, site, {branch, commit, since, timeoutMs = 25 * 60_000, onSeen}) {
	const end = Date.now() + timeoutMs;
	let last = '';
	let seen = false;
	let warned = false;
	while (Date.now() < end) {
		let list;
		try {
			list = await cf.listDeployments(site.project, {perPage: 10});
		} catch (e) {
			if ([401, 403, 404].includes(e.status)) throw new Error(`${site.domain}: ${e.message}`);
			if (!warned) log(`  ${site.domain}: ${e.message} (retrying)`);
			warned = true;
			await sleep(15_000);
			continue;
		}
		const d = list.find((x) => {
			const m = x.deployment_trigger?.metadata || {};
			return m.branch === branch && (!commit || m.commit_hash === commit) && (!since || x.created_on >= since);
		});
		if (d) {
			if (!seen && onSeen) await onSeen(d);
			seen = true;
			const info = describe(d);
			if (info.state !== last) log(`  ${site.domain}: ${info.state}`);
			last = info.state;
			if (info.done) return d;
		}
		await sleep(seen ? 15_000 : 5_000);
	}
	throw new Error(`${site.domain}: no finished build of ${branch} after ${timeoutMs / 60_000} min (see cf-sites status)`);
}

async function runRelease() {
	const configPath = locateConfig();
	const {config, top, detected} = load(configPath);
	const all = resolveSites(config, detected);
	const sites = positionals.length > 1 ? pick(all, positionals.slice(1)) : all.filter((s) => s.releases || opts.once);
	if (!sites.length) throw new Error('no site has "releases": true in sites.json (or pass --once to release without it)');
	const refused = sites.filter((s) => !s.releases && !opts.once);
	if (refused.length) {
		throw new Error(`${refused.map((s) => s.domain).join(', ')}: no "releases": true in sites.json; add it, or pass --once for this release only`);
	}
	const prefixes = [...new Set(sites.map((s) => s.releasePrefix))];
	if (prefixes.length > 1) throw new Error(`sites use different releasePrefix values (${prefixes.join(', ')}); one release branch cannot match them all`);
	const prefix = prefixes[0];

	const commit = git(top, 'rev-parse', '--verify', `${opts.ref || 'HEAD'}^{commit}`);
	if (!commit) throw new Error(`cannot resolve ${opts.ref || 'HEAD'}`);
	const remote = git(top, 'ls-remote', '--heads', 'origin', `${prefix}*`);
	if (remote === null) throw new Error('cannot reach origin (git ls-remote failed)');
	const taken = new Set(remote.split('\n').filter(Boolean).map((l) => l.split('\trefs/heads/')[1]));
	const today = new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD, local time
	const name = opts.name ? (opts.name.startsWith(prefix) ? opts.name : `${prefix}${opts.name}`) : nextReleaseName(prefix, today, taken);
	if (taken.has(name)) throw new Error(`origin already has ${name}; a release is never moved, pick another --name`);

	const cf = client();
	// --once: a project that does not build release branches is opened for THIS branch only
	// (with the site's env vars and secrets in its preview environment), and closed again as
	// soon as Cloudflare has queued the build (or on failure or Ctrl-C).
	const reopen = new Map();
	for (const s of sites) {
		const p = await cf.getProject(s.project);
		if (!p) throw new Error(`${s.domain}: no project yet; run cf-sites sync first`);
		if (!p.source?.config) throw new Error(`${s.domain}: the project is not connected to Git, it cannot build a release branch`);
		const src = p.source.config;
		const inc = src.preview_branch_includes || [];
		const builds = src.preview_deployment_setting === 'all' || (src.preview_deployment_setting === 'custom' && (inc.includes(`${prefix}*`) || inc.includes(name)));
		if (builds) continue;
		if (!opts.once) throw new Error(`${s.domain}: the project does not build ${prefix}* yet; run cf-sites sync first (or pass --once)`);
		reopen.set(s.project, {s, p, src, oldPreview: p.deployment_configs?.preview?.env_vars || {}, written: [], open: false});
	}

	// Two steps, each run once and awaited by every caller (a Ctrl-C during a close waits for it):
	// - closeBranches: as soon as the build is queued, stop building other branches;
	// - closeEnv: once the build is over, put the preview env back. Not earlier: the queued
	//   build may read the env when it starts.
	const once = (r, key, fn) => (r[key] ??= (async () => {
		await r.opening.catch(() => {}); // never race the open request (a failed open is still closed)
		return fn();
	})());
	const closeBranches = (r) =>
		once(r, 'branchesClosed', async () => {
			try {
				const back = {...r.src, preview_branch_includes: r.src.preview_branch_includes ?? ['*']};
				await cf.updateProject(r.s.project, {source: {type: r.p.source.type, config: back}});
				log(`  ${r.s.domain}: release builds closed again (--once)`);
			} catch (e) {
				process.exitCode = 1;
				log(`  x ${r.s.domain}: could not close release builds again: ${e.message}. Check the project's preview settings (cf-sites sync sets them back to sites.json's)`);
			}
		});
	const closeEnv = (r) =>
		once(r, 'envClosed', async () => {
			// Keys we added are removed, plain values we replaced come back.
			// A secret we replaced cannot be read back from the API, so it keeps the site's value.
			const env = {};
			let kept = 0;
			for (const k of r.written) {
				const old = r.oldPreview[k];
				if (!old) env[k] = null;
				else if (old.type === 'plain_text') env[k] = {type: 'plain_text', value: old.value};
				else kept++;
			}
			if (!Object.keys(env).length && !kept) return;
			try {
				if (Object.keys(env).length) await cf.updateProject(r.s.project, {deployment_configs: {preview: {env_vars: env}}});
				log(`  ${r.s.domain}: preview env put back (--once)${kept ? `; ${kept} preview secret(s) it replaced keep the site's value` : ''}`);
			} catch (e) {
				process.exitCode = 1;
				log(`  x ${r.s.domain}: could not put the preview env back: ${e.message}`);
			}
		});
	const restore = () => Promise.all([...reopen.values()].filter((r) => r.opening).map(async (r) => {
		await closeBranches(r);
		await closeEnv(r);
	}));
	let stopping = false;
	const onSignal = (sig) => {
		stopping = true; // no new open or push starts after this
		log(`\n${sig}: closing release builds again before exiting (a build already queued may run without the site's env)`);
		restore().finally(() => process.exit(sig === 'SIGTERM' ? 143 : 130));
	};
	process.once('SIGINT', onSignal);
	process.once('SIGTERM', onSignal);

	let failed = 0;
	const results = [];
	try {
		for (const r of reopen.values()) {
			const env = Object.fromEntries(Object.entries(r.s.env).map(([k, value]) => [k, {type: 'plain_text', value}]));
			for (const [k, value] of Object.entries(readSecrets(r.s, top))) env[k] = {type: 'secret_text', value};
			r.written = Object.keys(env);
			r.opening = cf.updateProject(r.s.project, {
				source: {type: r.p.source.type, config: {...r.src, preview_deployment_setting: 'custom', preview_branch_includes: [name]}},
				deployment_configs: {preview: {env_vars: env}},
			});
			await r.opening;
			if (stopping) throw new Error('interrupted');
			log(`  ${r.s.domain}: building ${name} for this release only (--once)`);
		}
		if (stopping) throw new Error('interrupted');

		const since = new Date(Date.now() - 60_000).toISOString();
		log(`releasing ${commit.slice(0, 8)} as ${name}`);
		try {
			// The lease with an empty value makes the push fail if the branch appeared meanwhile:
			// a release is never moved.
			execFileSync('git', ['-C', top, 'push', `--force-with-lease=refs/heads/${name}:`, 'origin', `${commit}:refs/heads/${name}`], {stdio: ['ignore', 'inherit', 'inherit']});
		} catch {
			throw new Error(`git push of ${name} failed`);
		}
		// In parallel, so every opened project is closed as soon as its own build is queued.
		const settled = await Promise.allSettled(
			sites.map((s) => {
				const r = reopen.get(s.project);
				return waitFor(cf, s, {branch: name, commit, since, onSeen: r ? () => closeBranches(r) : undefined});
			}),
		);
		settled.forEach((res, i) => {
			if (res.status === 'fulfilled') results.push({s: sites[i], d: res.value});
			else {
				failed++;
				log(`  x ${res.reason.message}`);
			}
		});
	} finally {
		await restore();
		process.off('SIGINT', onSignal);
		process.off('SIGTERM', onSignal);
	}
	log('');
	for (const {s, d} of results) {
		const info = describe(d);
		if (info.state !== 'deployed') {
			failed++;
			log(`${s.domain}  ${name}: ${info.state} (cf-sites logs ${s.domain})`);
			continue;
		}
		log(`${s.domain}  ${name}`);
		log(`  dated    ${(d.aliases || [])[0] || branchAliasUrl(name, s.project)}`);
		log(`  build    ${d.url}`);
	}
	if (failed) process.exitCode = 1;
}

async function runSync(domains, apply) {
	const configPath = locateConfig();
	const {config, top, detected} = load(configPath);
	const sites = pick(resolveSites(config, detected), domains);
	const cf = client();
	let failed = 0;
	for (const site of sites) {
		try {
			await syncSite(cf, site, top, apply);
		} catch (e) {
			failed++;
			log(`  x ${e.message}`);
		}
	}
	log(`\n${apply ? 'synced' : 'planned'} ${sites.length - failed}/${sites.length} site(s)${apply ? '' : ' (nothing changed; run cf-sites sync to apply)'}`);
	if (failed) process.exitCode = 1;
}

async function main() {
	const [cmd, ...rest] = positionals;
	if (opts.help || !cmd) {
		log(HELP);
		return;
	}
	switch (cmd) {
		case 'list': {
			const {config, detected} = load(locateConfig());
			for (const s of resolveSites(config, detected)) {
				log(`${s.domain}`);
				log(`  project  ${s.project} (https://${s.project}.pages.dev)`);
				log(`  repo     ${s.repo.type}:${s.repo.owner}/${s.repo.name}@${s.branch}${s.rootDir ? ` root=${s.rootDir}` : ''}`);
				log(`  build    ${s.buildCommand} -> ${s.outputDir}`);
				log(`  env      ${Object.entries(s.env).map(([k, v]) => `${k}=${v}`).join(' ')}`);
				if (s.secretsFrom) log(`  secrets  from ${s.secretsFrom}`);
			}
			return;
		}
		case 'plan':
			return runSync(rest, false);
		case 'sync':
			return runSync(rest, true);
		case 'add': {
			const domain = rest[0]?.toLowerCase();
			if (!domain || rest.length !== 1) throw new Error('usage: cf-sites add <domain> [--mode <mode>]');
			const configPath = locateConfig();
			const {config} = load(configPath, {allowMissing: true});
			config.sites ??= [];
			const exists = config.sites.some((s) => (typeof s === 'string' ? s : s.domain).toLowerCase() === domain);
			if (exists) {
				log(`${domain} is already in ${configPath}`);
			} else {
				config.sites.push(opts.mode ? {domain, mode: opts.mode} : domain);
				writeFileSync(configPath, JSON.stringify(config, null, '\t') + '\n');
				log(`added ${domain} to ${configPath}`);
			}
			if (!opts['no-sync']) return runSync([domain], true);
			return;
		}
		case 'status': {
			const {config, detected} = load(locateConfig());
			const cf = client();
			for (const s of pick(resolveSites(config, detected), rest)) {
				const p = await cf.getProject(s.project);
				if (!p) {
					log(`${s.domain}: no project (run cf-sites sync)`);
					continue;
				}
				const d = p.latest_deployment;
				const stage = d?.latest_stage;
				const commit = d?.deployment_trigger?.metadata?.commit_hash?.slice(0, 8) || '?';
				log(`${s.domain}`);
				log(`  latest   ${d ? `${stage?.name} ${stage?.status} (${commit}, ${d.created_on})` : 'none'}`);
				if (d) log(`  build    ${d.url}`);
				log(`  live     ${p.canonical_deployment ? p.canonical_deployment.url : 'nothing yet'}`);
				for (const dom of await cf.listDomains(s.project)) log(`  domain   ${dom.name} ${dom.status}`);
				if (d) log(`  details  https://dash.cloudflare.com/${await cf.accountId()}/pages/view/${s.project}/${d.id}`);
			}
			return;
		}
		case 'logs': {
			const {config, detected} = load(locateConfig());
			const cf = client();
			const sites = pick(resolveSites(config, detected), rest);
			if (sites.length !== 1) throw new Error('usage: cf-sites logs <domain> (needed when sites.json lists several)');
			const p = await cf.getProject(sites[0].project);
			if (!p?.latest_deployment) throw new Error(`${sites[0].domain}: no deployment yet`);
			const {data = []} = await cf.deploymentLogs(sites[0].project, p.latest_deployment.id);
			for (const l of data) log(`${l.ts?.slice(11, 19) || ''} ${l.line}`);
			return;
		}
		case 'deploy': {
			const {config, detected} = load(locateConfig());
			const cf = client();
			const sites = pick(resolveSites(config, detected), rest);
			const started = [];
			for (const s of sites) {
				const d = await cf.deployBranch(s.project, s.branch);
				started.push({s, d});
				log(`${s.domain}: build of ${s.branch} started`);
			}
			if (!opts.wait) return;
			for (const {s, d} of started) {
				const done = await waitFor(cf, s, {branch: s.branch, since: d.created_on});
				const info = describe(done);
				log(`${s.domain}: ${info.state}  ${done.url}  (${info.commit})`);
				if (info.state !== 'deployed') process.exitCode = 1;
			}
			return;
		}
		case 'versions': {
			const {config, detected} = load(locateConfig());
			const cf = client();
			const limit = Math.min(Math.max(parseInt(opts.limit || '10', 10) || 10, 1), 25);
			for (const s of pick(resolveSites(config, detected), rest)) {
				log(s.domain);
				const p = await cf.getProject(s.project);
				if (!p) {
					log('  no project (run cf-sites sync)');
					continue;
				}
				const liveId = p.canonical_deployment?.id;
				for (const d of await cf.listDeployments(s.project, {perPage: limit})) {
					const info = describe(d);
					const dated = info.branch.startsWith(s.releasePrefix) ? `  ${(d.aliases || [])[0] || branchAliasUrl(info.branch, s.project)}` : '';
					const mark = d.id === liveId ? ' <- live on ' + s.domain : '';
					log(`  ${when(d.created_on)}  ${info.branch}@${info.commit}  ${info.state}  ${d.url}${dated}${mark}`);
				}
			}
			return;
		}
		case 'release':
			return runRelease();
		case 'wait': {
			// After a git push: wait for the build of that commit and print its own URL.
			const {config, top, detected} = load(locateConfig());
			const cf = client();
			const sites = pick(resolveSites(config, detected), rest);
			for (const s of sites) {
				const commit = git(top, 'rev-parse', '--verify', `${opts.ref || `origin/${s.branch}`}^{commit}`);
				if (!commit) throw new Error(`cannot resolve ${opts.ref || `origin/${s.branch}`} (git fetch?)`);
				const d = await waitFor(cf, s, {branch: s.branch, commit});
				const info = describe(d);
				log(`${s.domain}  ${s.branch}@${info.commit}: ${info.state}`);
				log(`  build    ${d.url}`);
				if (info.state !== 'deployed') process.exitCode = 1;
			}
			return;
		}
		default:
			throw new Error(`unknown command ${cmd} (see cf-sites --help)`);
	}
}

main().catch((e) => {
	console.error(`cf-sites: ${e.message}`);
	process.exitCode = 1;
});
