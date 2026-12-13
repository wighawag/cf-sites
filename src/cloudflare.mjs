// A minimal Cloudflare API client: only the calls cf-sites needs.
// It never logs request bodies (they may hold secret env vars).

const API = 'https://api.cloudflare.com/client/v4';

export class CloudflareError extends Error {
	constructor(message, status, codes) {
		super(message);
		this.status = status;
		this.codes = codes;
	}
}

export function createClient({token, accountId, fetchImpl = globalThis.fetch}) {
	if (!token) throw new Error('missing CF_API_TOKEN (or CLOUDFLARE_API_TOKEN)');

	async function call(method, path, {json, form} = {}) {
		const headers = {Authorization: `Bearer ${token}`};
		let body;
		if (json !== undefined) {
			headers['Content-Type'] = 'application/json';
			body = JSON.stringify(json);
		} else if (form) {
			body = form;
		}
		const res = await fetchImpl(`${API}${path}`, {method, headers, body});
		let data;
		try {
			data = await res.json();
		} catch {
			data = {success: false, errors: [{code: res.status, message: `HTTP ${res.status} (non-JSON response)`}]};
		}
		if (!res.ok || !data.success) {
			const errors = data.errors || [];
			const message = errors.map((e) => `${e.code}: ${e.message}`).join('; ') || `HTTP ${res.status}`;
			throw new CloudflareError(`${method} ${path.replace(/\?.*$/, '')}: ${message}`, res.status, errors.map((e) => e.code));
		}
		return data.result;
	}

	let account = accountId;
	async function acct() {
		if (!account) {
			let ids = (await call('GET', '/accounts?per_page=50')).map((a) => a.id);
			if (ids.length === 0) {
				// A token without Account Settings:Read lists no accounts, but its zones name theirs.
				const zones = await call('GET', '/zones?per_page=50').catch(() => []);
				ids = [...new Set(zones.map((z) => z.account?.id).filter(Boolean))];
			}
			if (ids.length !== 1) {
				throw new Error(`cannot tell which account to use (the token sees ${ids.length}); set CF_ACCOUNT_ID`);
			}
			account = ids[0];
		}
		return `/accounts/${account}`;
	}
	const proj = async (name) => `${await acct()}/pages/projects/${encodeURIComponent(name)}`;

	return {
		async getProject(name) {
			try {
				return await call('GET', await proj(name));
			} catch (e) {
				if (e.status === 404 || e.codes?.includes(8000007)) return null;
				throw e;
			}
		},
		async createProject(body) {
			return call('POST', `${await acct()}/pages/projects`, {json: body});
		},
		async updateProject(name, patch) {
			return call('PATCH', await proj(name), {json: patch});
		},
		async listDomains(name) {
			return call('GET', `${await proj(name)}/domains`);
		},
		async addDomain(name, domain) {
			return call('POST', `${await proj(name)}/domains`, {json: {name: domain}});
		},
		async accountId() {
			return (await acct()).split('/')[2];
		},
		async listDeployments(name, {env, perPage = 25} = {}) {
			const q = new URLSearchParams({per_page: String(perPage)});
			if (env) q.set('env', env);
			return call('GET', `${await proj(name)}/deployments?${q}`);
		},
		async deploymentLogs(name, deploymentId) {
			return call('GET', `${await proj(name)}/deployments/${deploymentId}/history/logs`);
		},
		async deployBranch(name, branch) {
			const form = new FormData();
			form.set('branch', branch);
			return call('POST', `${await proj(name)}/deployments`, {form});
		},
		/** The Cloudflare zone (in this account) that holds domain, or null. */
		async findZone(domain) {
			const id = (await acct()).split('/')[2];
			const labels = domain.split('.');
			for (let i = 0; i <= labels.length - 2; i++) {
				const name = labels.slice(i).join('.');
				const zones = await call('GET', `/zones?name=${encodeURIComponent(name)}&account.id=${id}`);
				if (zones.length) return zones[0];
			}
			return null;
		},
		async listDns(zoneId, name) {
			return call('GET', `/zones/${zoneId}/dns_records?name=${encodeURIComponent(name)}&per_page=100`);
		},
		async createDns(zoneId, record) {
			return call('POST', `/zones/${zoneId}/dns_records`, {json: record});
		},
		async deleteDns(zoneId, recordId) {
			return call('DELETE', `/zones/${zoneId}/dns_records/${recordId}`);
		},
	};
}
