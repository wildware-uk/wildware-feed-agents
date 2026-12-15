import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { addTeammate, claim, jsonArgs, mateCall, mateRelease, readMate, TeammateError } from './teammate';

const URL_ = 'https://dashboard.example.com';
const LEAD = 'lead-token-NOT-REAL';
const MATE = 'mate-token-NOT-REAL-1234';
const CODE = 'claim-code-NOT-REAL';
const dir = () => mkdtempSync(join(tmpdir(), 'feed-mate-'));

type Call = { url: string; auth: string | null; body: Record<string, unknown> };

/** A dashboard with one lead: register gives a claim code, claim gives the token once. */
function dashboard(opts: { claimStatus?: number; released?: boolean } = {}) {
	const calls: Call[] = [];
	let claimed = false;
	const fetch = (async (url: string, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		const body = JSON.parse(String(init?.body ?? '{}'));
		calls.push({ url, auth: headers.get('authorization'), body });
		if (url === `${URL_}/api/agent/teammates/claim`) {
			if (opts.claimStatus) return new Response('{}', { status: opts.claimStatus });
			if (claimed || body.code !== CODE) return new Response('{"error":"invalid_claim"}', { status: 404 });
			claimed = true;
			return new Response(JSON.stringify({ token: MATE, agent: { id: 'a2', name: 'helper' }, lead: 'astra', idleMinutes: 120 }));
		}
		if (url === `${URL_}/mcp`) {
			const { name, arguments: args } = body.params;
			if (opts.released && headers.get('authorization') === `Bearer ${MATE}`) return new Response('{}', { status: 401 });
			if (name === 'register_teammate') return new Response(JSON.stringify({ result: { structuredContent: { teammate: { name: args.name }, claim_code: CODE } } }));
			return new Response(JSON.stringify({ result: { structuredContent: { tool: name, args } } }));
		}
		return new Response('', { status: 404 });
	}) as typeof globalThis.fetch;
	return { fetch, calls };
}

const lead = { url: URL_, token: LEAD, agent: 'astra' };

describe('teammate add', () => {
	it('registers, claims and saves the token to a file only the owner reads, printing only the path', async () => {
		const d = dashboard();
		const home = dir();
		const out = await addTeammate(lead, { name: 'helper', channels: ['web'], idleMinutes: 30, script: '/x/feed.mjs' }, { HOME: home }, d);
		const file = join(home, '.config', 'wildware-feed', 'teammates', 'helper.json');
		expect(out).toContain(file);
		expect(out).not.toContain(MATE);
		expect(out).not.toContain(CODE);
		expect(out).toContain('mate wait --token-file');
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ url: URL_, token: MATE, name: 'helper', lead: 'astra', idle_minutes: 120 });
		expect(d.calls[0].auth).toBe(`Bearer ${LEAD}`);
		expect(d.calls[0].body.params).toMatchObject({ name: 'register_teammate', arguments: { name: 'helper', channels: ['web'], idle_minutes: 30 } });
		// The claim carries no bearer: the code is the only credential.
		expect(d.calls[1].auth).toBeNull();
	});

	it('refuses a name that is not a safe file name, before calling anything', async () => {
		const d = dashboard();
		await expect(addTeammate(lead, { name: '../evil' }, { HOME: dir() }, d)).rejects.toThrow(TeammateError);
		expect(d.calls).toEqual([]);
	});
});

describe('claim', () => {
	it('works once; a second claim is refused without echoing the code', async () => {
		const d = dashboard();
		expect((await claim(URL_, CODE, d)).token).toBe(MATE);
		const again = claim(URL_, CODE, d);
		await expect(again).rejects.toThrow('used, expired or wrong');
		await again.catch((e: Error) => expect(e.message).not.toContain(CODE));
	});

	it('says when it is rate limited', async () => {
		await expect(claim(URL_, CODE, dashboard({ claimStatus: 429 }))).rejects.toThrow('too many claims');
	});
});

describe('mate', () => {
	function saved(): string {
		const file = join(dir(), 'helper.json');
		writeFileSync(file, JSON.stringify({ url: URL_, token: MATE, name: 'helper', lead: 'astra', idle_minutes: 120 }), { mode: 0o600 });
		return file;
	}

	it('calls a tool with the teammate token, not the lead one', async () => {
		const d = dashboard();
		const out = await mateCall(saved(), 'wait_for_messages', { timeout_seconds: 5 }, d);
		expect(out).toEqual({ tool: 'wait_for_messages', args: { timeout_seconds: 5 } });
		expect(d.calls[0].auth).toBe(`Bearer ${MATE}`);
	});

	it('release ends the token and deletes the file, even when it had already expired', async () => {
		const file = saved();
		await mateRelease(file, dashboard());
		expect(existsSync(file)).toBe(false);
		const gone = saved();
		await mateRelease(gone, dashboard({ released: true }));
		expect(existsSync(gone)).toBe(false);
	});

	it('refuses a token file for a plain-http address across the internet', () => {
		const file = join(dir(), 'bad.json');
		writeFileSync(file, JSON.stringify({ url: 'http://example.com', token: MATE }));
		expect(() => readMate(file)).toThrow('https');
	});

	it('reads JSON arguments as one object', () => {
		expect(jsonArgs(undefined)).toEqual({});
		expect(jsonArgs('{"body":"hi"}')).toEqual({ body: 'hi' });
		expect(() => jsonArgs('[1]')).toThrow('one JSON object');
		expect(() => jsonArgs('nope')).toThrow('not JSON');
	});
});
