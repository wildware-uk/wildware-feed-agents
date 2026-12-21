import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBridge } from './bridge';
import { codexConfigUrl, readSettings, sessionStart, sessionStartWithSkills, settingsFrom, skillsCommand } from './cli';
import { runDoorbell } from './codex';
import { runMonitor } from './monitor';
import { Store } from './store';
import { fakeHome, FakeDashboard, put, skillMd, text, tree, URL_ } from './skills-fake';

/**
 * Shared skills in the things that carry them: the channel, the monitor, the Codex doorbell,
 * the two SessionStart hooks and the command line. None of them may say a word to a model.
 */
const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const updated = event('skill.updated', { name: 'triage', version: 2, change: 'edited' });

/** A dashboard whose stream sends [frames] and then stays open until [stop]. */
function streaming(server: FakeDashboard, frames: string[]) {
	const stop = new AbortController();
	server.answer = (call) => {
		if (call.path !== '/api/agent/stream') return null;
		const body = new ReadableStream<Uint8Array>({
			start(out) {
				for (const frame of frames) out.enqueue(new TextEncoder().encode(frame));
				stop.signal.addEventListener('abort', () => out.close());
			}
		});
		return new Response(body);
	};
	return stop;
}

function setup(tools?: ('claude' | 'codex')[]) {
	const at = fakeHome(tools);
	const server = new FakeDashboard();
	server.save('triage', 'v1\n');
	const store = Store.for(mkdtempSync(join(tmpdir(), 'feed-cli-')), '/work/app', () => null);
	store.savePaired({ url: URL_, name: 'laptop', agent_id: 'A1', token: 'paired-token', project: store.root, paired_at: '' });
	const env: NodeJS.ProcessEnv = { ...at.env, CLAUDE_PLUGIN_OPTION_DASHBOARD_URL: URL_ };
	return { ...at, server, store, env };
}

afterEach(() => vi.restoreAllMocks());

describe('the skill.updated event', () => {
	it('tells the sync, and is never a notification', async () => {
		const server = new FakeDashboard();
		const stop = streaming(server, [updated, updated, 'event: skill.updated\ndata: not json\n\n']);
		const notify = vi.fn(async () => {});
		const onSkillUpdated = vi.fn();
		const done = runBridge({ baseUrl: URL_, token: 't', fetch: server.fetch, signal: stop.signal, sleep: async () => {}, log: () => {}, notify, onSkillUpdated });
		await vi.waitFor(() => expect(onSkillUpdated).toHaveBeenCalledTimes(3));
		stop.abort();
		await done;
		expect(notify).not.toHaveBeenCalled();
	});

	it('is ignored by a host that does not sync, and a sync that throws does not drop the stream', async () => {
		for (const onSkillUpdated of [undefined, () => { throw new Error('no'); }]) {
			const server = new FakeDashboard();
			const stop = streaming(server, [updated, event('work', { type: 'work', unread_messages: 0, open_tasks: 2, pending_approvals: 0, at: '' })]);
			const notify = vi.fn(async () => {});
			const done = runBridge({ baseUrl: URL_, token: 't', fetch: server.fetch, signal: stop.signal, sleep: async () => {}, log: () => {}, notify, onSkillUpdated });
			await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
			stop.abort();
			await done;
		}
	});
});

describe('the monitor and the doorbell', () => {
	it('the monitor syncs without writing a line about it', async () => {
		const { server, env, claude } = setup(['claude']);
		const stop = streaming(server, [updated]);
		const lines: string[] = [];
		const done = runMonitor({ baseUrl: URL_, token: 't', fetch: server.fetch, signal: stop.signal, sleep: async () => {}, log: () => {}, write: (l) => lines.push(l), skills: { env } });
		await vi.waitFor(() => expect(text(claude, 'triage/SKILL.md')).toContain('v1'));
		stop.abort();
		await done;
		expect(lines.join('\n')).not.toMatch(/skill/i);
	});

	it('the monitor stays quiet when the dashboard has no shared skills', async () => {
		const { server, env, home } = setup(['claude']);
		const before = tree(home);
		const stop = streaming(server, []);
		const stream = server.answer!;
		server.answer = (call) => stream(call) ?? new Response('', { status: 404 });
		const lines: string[] = [];
		const done = runMonitor({ baseUrl: URL_, token: 't', fetch: server.fetch, signal: stop.signal, sleep: async () => {}, log: () => {}, write: (l) => lines.push(l), skills: { env } });
		await vi.waitFor(() => expect(server.asked('GET', '/api/agent/skills')).toBe(1));
		await new Promise((r) => setTimeout(r, 20));
		stop.abort();
		await done;
		expect(lines).toEqual(['agent-dashboard monitor: connected — watching the dashboard for this session.']);
		expect(tree(home)).toEqual(before);
	});

	it('the doorbell syncs and rings nobody', async () => {
		const { server, env, agents } = setup(['codex']);
		const stop = streaming(server, [updated]);
		const connect = vi.fn(async () => { throw new Error('unused'); });
		const done = runDoorbell({
			baseUrl: URL_, token: 't', thread: 'x', fetch: server.fetch, signal: stop.signal, sleep: async () => {}, log: () => {},
			connectDaemon: connect, connectLocal: connect, burstMs: 0, skills: { env }
		});
		await vi.waitFor(() => expect(text(agents, 'triage/SKILL.md')).toContain('v1'));
		stop.abort();
		await done;
		expect(connect).not.toHaveBeenCalled();
	});

	it('neither touches a skills folder unless told to', async () => {
		const { server } = setup();
		const stop = streaming(server, []);
		const done = runMonitor({ baseUrl: URL_, token: 't', fetch: server.fetch, signal: stop.signal, sleep: async () => {}, log: () => {}, write: () => {} });
		await new Promise((r) => setTimeout(r, 20));
		stop.abort();
		await done;
		expect(server.asked('GET', '/api/agent/skills')).toBe(0);
	});
});

describe("Claude Code's SessionStart hook", () => {
	it('asks for a rescan when it wrote a skill, and carries the same text', async () => {
		const { server, store, env, claude } = setup(['claude']);
		const said = sessionStart(store, env);
		const out = await sessionStartWithSkills(store, env, { fetch: server.fetch });
		expect(JSON.parse(out)).toEqual({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: said, reloadSkills: true } });
		expect(existsSync(join(claude, 'triage/SKILL.md'))).toBe(true);
	});

	it('prints the plain text when nothing changed', async () => {
		const { server, store, env } = setup(['claude']);
		await sessionStartWithSkills(store, env, { fetch: server.fetch });
		expect(await sessionStartWithSkills(store, env, { fetch: server.fetch })).toBe(sessionStart(store, env));
	});

	it('asks for a rescan too when another session wrote it meanwhile', async () => {
		const { server, store, env, claude } = setup(['claude']);
		server.answer = async (call) => {
			if (call.path !== '/api/agent/skills') return null;
			server.answer = null;
			await sessionStartWithSkills(store, env, { fetch: server.fetch });
			return null;
		};
		expect(await sessionStartWithSkills(store, env, { fetch: server.fetch })).toContain('reloadSkills');
		expect(existsSync(join(claude, 'triage'))).toBe(true);
	});

	it.each([
		['the server hangs', { fetch: ((_: string, init: RequestInit) => new Promise((_, no) => init.signal!.addEventListener('abort', () => no(new Error('late'))))) as typeof fetch }],
		['the server is older', { fetch: (async () => new Response('', { status: 404 })) as typeof fetch }],
		['it is offline', { fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch }]
	])('prints the plain text, in good time, when %s', async (_, options) => {
		const { store, env } = setup(['claude']);
		const started = Date.now();
		expect(await sessionStartWithSkills(store, env, { ...options, budgetMs: 80 })).toBe(sessionStart(store, env));
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it.each([
		['by the option', { CLAUDE_PLUGIN_OPTION_SKILLS: 'off' }],
		['by the environment', { AGENT_DASHBOARD_SKILLS: 'off' }]
	])('asks nothing when skills are off %s', async (_, off) => {
		const { server, store, env } = setup(['claude']);
		expect(await sessionStartWithSkills(store, { ...env, ...off }, { fetch: server.fetch })).toBe(sessionStart(store, env));
		expect(server.calls).toEqual([]);
	});

	it('asks nothing for a project that is not paired', async () => {
		const { server, store, env } = setup(['claude']);
		store.forget();
		expect(await sessionStartWithSkills(store, env, { fetch: server.fetch })).toContain('not connected');
		expect(server.calls).toEqual([]);
	});

	it('saves the option for the channel and the monitor, which cannot see it', () => {
		const { store, env } = setup();
		sessionStart(store, { ...env, CLAUDE_PLUGIN_OPTION_SKILLS: 'off' });
		expect(readSettings(store)).toEqual({ url: URL_, monitor: 'auto', skills: 'off' });
		sessionStart(store, env);
		expect(readSettings(store)).toEqual({ url: URL_, monitor: 'auto' });
		expect(settingsFrom({ AGENT_DASHBOARD_SKILLS: 'Off' }).skills).toBe('off');
	});
});

describe('`feed.mjs skills`', () => {
	function command(s: ReturnType<typeof setup>, off = false) {
		const said: string[] = [];
		const run = (sub?: string, what?: string, note?: string) =>
			skillsCommand(sub, what, note, { env: s.env, cwd: s.home, target: { url: URL_, token: 't' }, off, fetch: s.server.fetch, say: (t) => said.push(t) });
		return { said, run };
	}

	it('syncs, says how things stand, and pushes', async () => {
		const s = setup(['claude']);
		const { said, run } = command(s);
		expect(await run('sync')).toBe(0);
		expect(await run('status')).toBe(0);
		put(join(s.claude, 'mine/SKILL.md'), skillMd('mine'));
		expect(await run('push', 'mine', 'why')).toBe(0);
		expect(said).toEqual(['Shared skills: 1 new.', 'triage (version 1): Claude Code up to date', expect.stringContaining('Shared mine as version 1')]);
		expect(s.server.calls.find((c) => c.method === 'PUT')!.body!.note).toBe('why');
	});

	it('turns off and on for the whole machine', async () => {
		const s = setup(['claude']);
		const { said, run } = command(s);
		expect(await run('off')).toBe(0);
		expect(await run('sync')).toBe(0);
		expect(s.server.calls).toEqual([]);
		expect(await run('on')).toBe(0);
		expect(await run('sync')).toBe(0);
		expect(existsSync(join(s.claude, 'triage'))).toBe(true);
		expect(said[0]).toMatch(/off/);
		expect(said[1]).toMatch(/off.*skills on/);
	});

	it('says when the option or the environment still holds them off', async () => {
		const s = setup(['claude']);
		const { said, run } = command(s, true);
		await run('on');
		expect(said[0]).toMatch(/still off/);
		expect(said[0]).toMatch(/AGENT_DASHBOARD_SKILLS/);
	});

	it('sends an edit of a synced skill when the option holds them off, and does not say it is followed', async () => {
		const s = setup(['claude']);
		await command(s).run('sync');
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'better\n'));
		const { said, run } = command(s, true);
		expect(await run('push', 'triage')).toBe(0);
		expect(said[0]).toMatch(/version 2.*off/);
		expect(said[0]).not.toMatch(/follows/);
	});

	it('says when the dashboard wants a pause, and fails so a script can tell', async () => {
		const s = setup(['claude']);
		const { said, run } = command(s);
		s.server.answer = (call) => (call.path.endsWith('/triage') ? new Response('', { status: 429 }) : null);
		expect(await run('sync')).toBe(1);
		expect(said).toEqual(['Shared skills: 1 still to come. The dashboard asked for a pause: run `skills sync` again in a minute.']);
	});

	it('fails plainly', async () => {
		const s = setup(['claude']);
		const { said, run } = command(s);
		expect(await run('push')).toBe(2);
		expect(await run()).toBe(2);
		expect(await run('push', 'nope')).toBe(1);
		s.server.answer = () => new Response('', { status: 401 });
		expect(await run('sync')).toBe(1);
		expect(said.at(-1)).toBe('Shared skills not synced: the dashboard refused this token.');
	});

	it('the Codex hook says nothing at all, whatever happens', async () => {
		const s = setup(['codex']);
		const { said, run } = command(s);
		expect(await run('hook')).toBe(0);
		expect(existsSync(join(s.agents, 'triage/SKILL.md'))).toBe(true);
		s.server.answer = () => new Response('', { status: 500 });
		expect(await run('hook')).toBe(0);
		expect(await skillsCommand('hook', undefined, undefined, { env: s.env, cwd: s.home, target: { problem: 'no token' }, off: false, say: (t) => said.push(t) })).toBe(0);
		expect(said).toEqual([]);
	});
});

describe("the dashboard's address from Codex's own config", () => {
	const at = (toml: string | null) => {
		const { home } = fakeHome(['codex']);
		if (toml !== null) writeFileSync(join(home, '.codex/config.toml'), toml);
		return codexConfigUrl({ HOME: home });
	};

	it('is the url of the agent-dashboard server', () => {
		expect(at('model = "x"\n[mcp_servers.other]\nurl = "https://other.example.com"\n\n[mcp_servers.agent-dashboard]\n# ours\nurl = "https://dashboard.example.com/mcp" # here\nbearer_token_env_var = "X"\n')).toBe('https://dashboard.example.com/mcp');
		expect(at("[mcp_servers.\"agent-dashboard\"]\nurl = 'https://dashboard.example.com/mcp?tools=all'\n")).toBe('https://dashboard.example.com/mcp');
	});

	it('is nothing when there is none', () => {
		expect(at(null)).toBeUndefined();
		expect(at('[mcp_servers.agent-dashboard]\ncommand = "x"\n[mcp_servers.other]\nurl = "https://other.example.com"\n')).toBeUndefined();
	});

	it('honours CODEX_HOME', () => {
		const { home } = fakeHome([]);
		mkdirSync(join(home, 'x'));
		writeFileSync(join(home, 'x/config.toml'), '[mcp_servers.agent-dashboard]\nurl = "https://dashboard.example.com/mcp"\n');
		expect(codexConfigUrl({ HOME: home, CODEX_HOME: join(home, 'x') })).toBe('https://dashboard.example.com/mcp');
	});
});

it('the hosts are given the switch: the channel, the monitor and the doorbell', () => {
	// The process wrappers aren't run in tests, so at least hold them to passing it on.
	const cli = readFileSync(new URL('./cli.ts', import.meta.url), 'utf8');
	expect(cli.match(/skills: \{ env, off/g)).toHaveLength(2);
	expect(readFileSync(new URL('./channel-bin.ts', import.meta.url), 'utf8')).toMatch(/off: \(\) => skillsAreOff\(store/);
});
