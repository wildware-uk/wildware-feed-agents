import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mate } from './cli';
import { readdirSync } from 'node:fs';
import { writeSecret } from './store';
import { addTeammate, messageLine, claim, claimToFile, jsonArgs, mateWait, mateMonitor, mateCall, mateRelease, readMate, TeammateError } from './teammate';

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
			if (name === 'wait_for_messages' && 'since' in args) return new Response(JSON.stringify({ result: { structuredContent: { answers: [], since: `after-${calls.length}` } } }));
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

describe('mate claim (a lead that called register_teammate itself)', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('swaps the code into a private file and prints only the path and brief', async () => {
		const d = dashboard();
		const home = dir();
		const out = await claimToFile(`${URL_}/api/agent/teammates/claim`, CODE, { name: 'helper', script: '/x/feed.mjs' }, { HOME: home }, d);
		const file = join(home, '.config', 'wildware-feed', 'teammates', 'helper.json');
		expect(out).toContain(file);
		expect(out).not.toContain(MATE);
		expect(out).not.toContain(CODE);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		// The claim_url the tool gave works as the address: the file keeps only the origin.
		expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ url: URL_, token: MATE, lead: 'astra' });
		expect(d.calls.map((c) => c.url)).toEqual([`${URL_}/api/agent/teammates/claim`]);
	});

	it('takes the code from stdin with "-", and needs a name, a code and an address', async () => {
		const d = dashboard();
		vi.stubGlobal('fetch', d.fetch);
		const home = dir();
		const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		try {
			expect(await mate('claim', ['helper', '-'], { url: URL_ }, { HOME: home }, '/x/feed.mjs', () => `${CODE}\n`)).toBe(0);
			const printed = write.mock.calls.map((c) => String(c[0])).join('');
			expect(printed).not.toContain(MATE);
			expect(printed).not.toContain(CODE);
			expect(readMate(join(home, '.config', 'wildware-feed', 'teammates', 'helper.json')).token).toBe(MATE);
			expect(await mate('claim', ['helper'], { url: URL_ }, { HOME: home })).toBe(2);
			expect(await mate('claim', ['helper', CODE], {}, { HOME: home })).toBe(2);
			expect(await mate('claim', ['../evil', CODE], { url: URL_ }, { HOME: home })).toBe(1);
			expect(await mate('claim', ['helper', CODE], { url: 'http://dashboard.example.com' }, { HOME: home })).toBe(1);
		} finally {
			write.mockRestore();
		}
	});
});

describe('mate wait', () => {
	it('keeps its cursor in the token file, so an answer between two waits is not lost', async () => {
		const d = dashboard();
		const home = dir();
		await addTeammate(lead, { name: 'helper' }, { HOME: home }, d);
		const file = join(home, '.config', 'wildware-feed', 'teammates', 'helper.json');
		await mateWait(file, { timeout_seconds: 1 }, d);
		await mateWait(file, { timeout_seconds: 1 }, d);
		const waits = d.calls.filter((c) => (c.body.params as { name?: string } | undefined)?.name === 'wait_for_messages');
		// The first wait starts from the beginning; the next goes on from what the first returned.
		expect((waits[0].body.params as { arguments: { since: string } }).arguments.since).toBe('0');
		expect((waits[1].body.params as { arguments: { since: string } }).arguments.since).toBe('after-3');
		const saved = JSON.parse(readFileSync(file, 'utf8'));
		expect(saved).toMatchObject({ token: MATE, name: 'helper', answers_since: 'after-4' });
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(waits.every((c) => c.auth === `Bearer ${MATE}`)).toBe(true);
	});
});

describe('mate monitor', () => {
	type Step = { status?: number; data?: Record<string, unknown> };
	/** A dashboard whose wait_for_messages answers from a script; get_messages gives an answer's value. */
	function scripted(steps: Step[]) {
		const waits: Record<string, unknown>[] = [];
		const fetch = (async (_url: string, init?: RequestInit) => {
			const { name, arguments: args } = JSON.parse(String(init?.body)).params;
			if (name === 'get_messages') return new Response(JSON.stringify({ result: { structuredContent: { thread: { card: { response: { value: 'Ship it' } } } } } }));
			waits.push(args);
			const step = steps.shift() ?? { data: { timed_out: true, messages: [], answers: [], since: 'end' } };
			if (step.status) return new Response('{}', { status: step.status });
			return new Response(JSON.stringify({ result: { structuredContent: step.data } }));
		}) as typeof globalThis.fetch;
		return { fetch, waits };
	}
	async function setup() {
		const home = dir();
		await addTeammate(lead, { name: 'helper' }, { HOME: home }, dashboard());
		return join(home, '.config', 'wildware-feed', 'teammates', 'helper.json');
	}
	/** Runs the monitor for [loops] loops with no real waiting. */
	async function run(steps: Step[], loops: number, file: string) {
		const s = scripted(steps);
		const lines: string[] = [];
		const sleeps: number[] = [];
		let n = 0;
		let t = 0;
		const code = await mateMonitor(file, {}, {
			fetch: s.fetch,
			write: (l) => lines.push(l),
			sleep: async (ms) => void sleeps.push(ms),
			stop: () => n++ >= loops,
			now: () => (t += 10)
		});
		return { code, lines, sleeps, waits: s.waits };
	}

	it('prints one line per message and per answer, and nothing on a timeout', async () => {
		const file = await setup();
		const r = await run(
			[
				{ data: { timed_out: true, messages: [], answers: [], since: 's1' } },
				{
					data: {
						timed_out: false,
						messages: [{ id: 'm1', thread: { kind: 'update', id: 'u1' }, author_name: 'owner', text: 'hello\nthere ' + 'x'.repeat(400) }],
						answers: [{ request_id: 'r1', state: 'answered' }],
						since: 's2'
					}
				}
			],
			2,
			file
		);
		expect(r.code).toBe(0);
		expect(r.lines).toHaveLength(2);
		expect(r.lines[0]).toMatch(/^message id=m1 from=owner reply update_id=u1: hello there x+…$/);
		expect(r.lines[0]).not.toContain('\n');
		expect(r.lines[1]).toBe('answer request_id=r1 state=answered value=Ship it');
	});

	it('goes on from the cursor each wait returned', async () => {
		const file = await setup();
		const r = await run([{ data: { timed_out: true, messages: [], answers: [], since: 's1' } }, { data: { timed_out: true, messages: [], answers: [], since: 's2' } }], 3, file);
		expect(r.waits.map((w) => w.since)).toEqual(['0', 's1', 's2']);
		expect(r.lines).toEqual([]);
		expect(r.waits[0]).toMatchObject({ timeout_seconds: 25, brief: true });
	});

	it('exits 1 with one line when the token ended', async () => {
		const file = await setup();
		const r = await run([{ status: 401 }], 5, file);
		expect(r.code).toBe(1);
		expect(r.lines).toEqual(['mate monitor: your token ended: stop and tell your lead']);
	});

	it('exits 1 when the token file is gone', async () => {
		const file = await setup();
		rmSync(file);
		const r = await run([], 5, file);
		expect(r.code).toBe(1);
		expect(r.lines[0]).toContain('your token ended');
	});

	it('retries quietly after a 500, backs off, then carries on', async () => {
		const file = await setup();
		const r = await run([{ status: 500 }, { status: 502 }, { data: { timed_out: false, messages: [{ id: 'm2', text: 'back' }], answers: [], since: 's9' } }], 3, file);
		expect(r.code).toBe(0);
		expect(r.sleeps.slice(0, 2)).toEqual([2000, 5000]);
		expect(r.lines).toEqual(['message id=m2 from=unknown reply message_id=m2: back']);
	});

	it('exits 0 by itself after --for, the last wait cut short to end in time', async () => {
		const file = await setup();
		let t = 1_000_000;
		const waits: Record<string, unknown>[] = [];
		let signals = 0;
		const fetch = (async (_u: string, init?: RequestInit) => {
			if (init?.signal) signals++;
			waits.push(JSON.parse(String(init?.body)).params.arguments);
			t += 25_000;
			return new Response(JSON.stringify({ result: { structuredContent: { timed_out: true, messages: [], answers: [], since: 's' } } }));
		}) as typeof globalThis.fetch;
		const code = await mateMonitor(file, { forMinutes: 1 }, { fetch, now: () => t, sleep: async () => {}, write: () => {} });
		expect(code).toBe(0);
		expect(waits.map((w) => w.timeout_seconds)).toEqual([25, 25, 10]);
		expect(signals).toBe(3);
	});

	it('does not end on a token file caught half-written', async () => {
		const file = await setup();
		const good = readFileSync(file, 'utf8');
		writeFileSync(file, '{"url": "http');
		const s = scripted([{ data: { timed_out: false, messages: [{ id: 'm3', text: 'ok' }], answers: [], since: 's1' } }]);
		const lines: string[] = [];
		let n = 0;
		const code = await mateMonitor(file, {}, { fetch: s.fetch, write: (l) => lines.push(l), sleep: async () => void writeFileSync(file, good), stop: () => n++ >= 2, now: () => (n += 0) + 1 });
		expect(code).toBe(0);
		expect(lines).toEqual(['message id=m3 from=unknown reply message_id=m3: ok']);
	});

	it('retries when a wait fails to connect or times out', async () => {
		const file = await setup();
		const calls: number[] = [];
		const fetch = (async () => {
			calls.push(1);
			if (calls.length === 1) throw new DOMException('timed out', 'TimeoutError');
			return new Response(JSON.stringify({ result: { structuredContent: { timed_out: true, messages: [], answers: [], since: 's' } } }));
		}) as typeof globalThis.fetch;
		const sleeps: number[] = [];
		let n = 0;
		const code = await mateMonitor(file, {}, { fetch, write: () => {}, sleep: async (ms) => void sleeps.push(ms), stop: () => n++ >= 2 });
		expect(code).toBe(0);
		expect(sleeps[0]).toBe(2000);
	});
});

describe('mate monitor, the token file and the deadline', () => {
	async function setup() {
		const home = dir();
		await addTeammate(lead, { name: 'helper' }, { HOME: home }, dashboard());
		return join(home, '.config', 'wildware-feed', 'teammates', 'helper.json');
	}

	it('exits 1 after the token file fails 3 reads in a row', async () => {
		const file = await setup();
		writeFileSync(file, 'not json');
		const lines: string[] = [];
		const sleeps: number[] = [];
		const code = await mateMonitor(file, {}, { fetch: (async () => new Response('{}')) as typeof globalThis.fetch, write: (l) => lines.push(l), sleep: async (ms) => void sleeps.push(ms) });
		expect(code).toBe(1);
		expect(sleeps).toHaveLength(2);
		expect(lines).toEqual(['mate monitor: token file unreadable: tell your lead']);
	});

	it('exits 1 when the token file has a bad address', async () => {
		const file = await setup();
		writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), url: 'http://example.com' }));
		const lines: string[] = [];
		const code = await mateMonitor(file, {}, { fetch: (async () => new Response('{}')) as typeof globalThis.fetch, write: (l) => lines.push(l), sleep: async () => {} });
		expect(code).toBe(1);
		expect(lines).toEqual(['mate monitor: token file unreadable: tell your lead']);
	});

	it('reads an answer with a 15 s cap, and skips the read near the deadline', async () => {
		const file = await setup();
		let t = 0;
		const reads: (AbortSignal | null | undefined)[] = [];
		let wait = 0;
		const fetch = (async (_u: string, init?: RequestInit) => {
			const { name } = JSON.parse(String(init?.body)).params;
			if (name === 'get_messages') {
				reads.push(init?.signal);
				return new Response(JSON.stringify({ result: { structuredContent: { thread: { card: { response: { value: 'Ship it' } } } } } }));
			}
			wait++;
			// The first answer lands with plenty of time; the second 20 s before --for ends.
			t = wait === 1 ? 1_000 : 40_000;
			return new Response(JSON.stringify({ result: { structuredContent: { timed_out: false, messages: [], answers: [{ request_id: `r${wait}`, state: 'answered' }], since: `s${wait}` } } }));
		}) as typeof globalThis.fetch;
		const lines: string[] = [];
		const code = await mateMonitor(file, { forMinutes: 1 }, { fetch, now: () => t, write: (l) => lines.push(l), sleep: async () => {}, stop: () => wait >= 2 });
		expect(code).toBe(0);
		expect(lines).toEqual(['answer request_id=r1 state=answered value=Ship it', 'answer request_id=r2 state=answered']);
		expect(reads).toHaveLength(1);
		expect(reads[0]).toBeInstanceOf(AbortSignal);
	});
});

describe('messageLine', () => {
	it('names the argument a reply takes', () => {
		expect(messageLine({ id: 'm1', thread: { kind: 'update', id: 'u1' }, author_name: 'owner', role: 'addressed', channel: 'x', text: 'hi' })).toBe(
			'message id=m1 from=owner role=addressed reply update_id=u1 channel=x: hi'
		);
		expect(messageLine({ id: 'm', thread: { kind: 'request', id: 'r1' }, author_name: 'owner', role: 'fyi', text: 'x' })).toBe('message id=m from=owner role=fyi reply request_id=r1: x');
		expect(messageLine({ id: 'm', thread: { kind: 'message', id: 'm0' }, author: 'a', text: 'x' })).toBe('message id=m from=a reply message_id=m0: x');
		expect(messageLine({ id: 'm9', text: 'x' })).toBe('message id=m9 from=unknown reply message_id=m9: x');
	});

	it('counts files only when there are some', () => {
		expect(messageLine({ id: 'm', files: 2, text: 'x' })).toBe('message id=m from=unknown reply message_id=m files=2: x');
		expect(messageLine({ id: 'm', files: 0, text: 'x' })).toBe('message id=m from=unknown reply message_id=m: x');
	});
});

describe('writeSecret', () => {
	it('replaces the file whole, keeps 0600 and leaves no temp file', () => {
		const d = dir();
		const f = join(d, 'sub', 'a.json');
		writeSecret(f, { a: 1 });
		writeSecret(f, { a: 2 });
		expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ a: 2 });
		expect(statSync(f).mode & 0o777).toBe(0o600);
		expect(readdirSync(join(d, 'sub'))).toEqual(['a.json']);
	});
});
