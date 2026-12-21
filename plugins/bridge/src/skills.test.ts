import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { describeStatus, describeSync, keepSkillsSynced, MARKER, pushSkill, setSkillsOff, skillFolders, skillsOff, syncSkills, WORK, type SyncOptions } from './skills';
import { fakeHome, FakeDashboard, mode, put, skillMd, text, tree, URL_ } from './skills-fake';

/**
 * Shared skills on this machine. The folders belong to the person: everything here is about
 * writing the team's skills beside theirs without ever changing or losing anything of theirs.
 */
function setup(tools?: ('claude' | 'codex')[]) {
	const at = fakeHome(tools);
	const server = new FakeDashboard();
	const options: SyncOptions = { baseUrl: URL_, token: 'a-token', env: at.env, fetch: server.fetch, lockWaitMs: 60 };
	return { ...at, server, options, sync: (more: Partial<SyncOptions> = {}) => syncSkills({ ...options, ...more }) };
}
const states = (report: Awaited<ReturnType<typeof syncSkills>>) => report.items.map((i) => `${i.tool} ${i.name}: ${i.state}`).sort();

describe('which folders', () => {
	it('is each tool whose config folder is there', () => {
		const at = fakeHome(['claude']);
		expect(skillFolders(at.env).map((f) => f.dir)).toEqual([at.claude]);
		expect(skillFolders(fakeHome([]).env)).toEqual([]);
		expect(skillFolders({})).toEqual([]);
	});

	it('honours CLAUDE_CONFIG_DIR and CODEX_HOME', () => {
		const at = fakeHome([]);
		mkdirSync(join(at.home, 'c'));
		mkdirSync(join(at.home, 'x'));
		const env = { ...at.env, CLAUDE_CONFIG_DIR: join(at.home, 'c'), CODEX_HOME: join(at.home, 'x') };
		expect(skillFolders(env).map((f) => f.dir)).toEqual([join(at.home, 'c/skills'), at.agents]);
	});
});

describe('syncing', () => {
	it('writes each skill for each tool, with plain modes and a marker', async () => {
		const { server, sync, claude, agents } = setup();
		const saved = server.save('deploy-notes', 'v1\n', [{ path: 'scripts/run.sh', content: 'echo hi\n', executable: true }]);

		const report = await sync();

		expect(report).toMatchObject({ ok: true, changed: true });
		for (const dir of [claude, agents]) {
			expect(text(dir, 'deploy-notes/SKILL.md')).toBe(saved.files[0].content);
			expect(mode(dir, 'deploy-notes/SKILL.md')).toBe(0o644);
			expect(mode(dir, 'deploy-notes/scripts/run.sh')).toBe(0o755);
			expect(mode(dir, 'deploy-notes')).toBe(0o755);
			expect(mode(dir, 'deploy-notes/scripts')).toBe(0o755);
			expect(JSON.parse(text(dir, 'deploy-notes', MARKER))).toMatchObject({ name: 'deploy-notes', dashboard: URL_, team: 'team-1', version: 1, digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
			expect(readdirSync(dir)).toEqual(['deploy-notes']);
		}
		expect(server.calls[0].headers.authorization).toBe('Bearer a-token');
	});

	it('does nothing the second time, and asks only for the list', async () => {
		const { server, sync, claude } = setup();
		server.save('deploy-notes');
		await sync();
		const before = lstatSync(join(claude, 'deploy-notes')).ino;
		server.calls = [];

		expect(await sync()).toMatchObject({ ok: true, changed: false });

		expect(server.calls.map((c) => c.path)).toEqual(['/api/agent/skills']);
		expect(lstatSync(join(claude, 'deploy-notes')).ino).toBe(before);
	});

	it('updates a changed skill whole, dropping files it no longer has', async () => {
		const { server, sync, claude } = setup();
		server.save('deploy-notes', 'v1\n', [{ path: 'old.md', content: 'old', executable: false }]);
		await sync();
		server.save('deploy-notes', 'v2\n');

		expect((await sync()).changed).toBe(true);

		expect(text(claude, 'deploy-notes/SKILL.md')).toContain('v2');
		expect(existsSync(join(claude, 'deploy-notes/old.md'))).toBe(false);
		expect(JSON.parse(text(claude, 'deploy-notes', MARKER)).version).toBe(2);
	});

	it('removes a skill switched off or deleted on the dashboard', async () => {
		const { server, sync, claude, agents } = setup();
		server.save('deploy-notes');
		server.save('triage');
		await sync();
		server.skills.delete('triage');

		const report = await sync();

		expect(states(report)).toContain('Codex triage: removed');
		expect(readdirSync(claude)).toEqual(['deploy-notes']);
		expect(readdirSync(agents)).toEqual(['deploy-notes']);
	});

	it('takes a real empty list as an empty library', async () => {
		const { server, sync, claude } = setup();
		server.save('triage');
		await sync();
		server.skills.clear();
		await sync();
		expect(readdirSync(claude)).toEqual([]);
	});

	it('makes no skills folder when there is nothing to write', async () => {
		const { sync, home } = setup();
		await sync();
		expect(tree(home)).toEqual(['.claude', '.codex']);
	});

	it('ignores what a file browser or Python leaves in a synced folder', async () => {
		const { server, sync, claude } = setup();
		server.save('triage', 'v1\n');
		await sync();
		put(join(claude, 'triage/.DS_Store'), 'x');
		put(join(claude, 'triage/Desktop.ini'), 'x');
		put(join(claude, 'triage/thumbs.db'), '\0');
		put(join(claude, 'triage/scripts/__pycache__/a.pyc'), '\0');
		server.save('triage', 'v2\n');
		await sync();
		expect(text(claude, 'triage/SKILL.md')).toContain('v2');
	});

	it('trusts the marker for the run bit on a disk that has none', async () => {
		const { server, sync, claude } = setup();
		server.save('triage', 'v1\n', [{ path: 'run.sh', content: 'x', executable: false }]);
		await sync();
		const marker = JSON.parse(text(claude, 'triage', MARKER));
		put(join(claude, 'triage', MARKER), JSON.stringify({ ...marker, executable: [] }));
		chmodSync(join(claude, 'triage/run.sh'), 0o755);
		server.save('triage', 'v2\n');
		await sync();
		expect(text(claude, 'triage/SKILL.md')).toContain('v2');
	});
});

describe("the person's own files", () => {
	it("leaves their own skill of the same name alone, and says it wins", async () => {
		const { server, sync, claude, agents } = setup();
		put(join(claude, 'triage/SKILL.md'), 'mine');
		server.save('triage');

		const report = await sync();

		expect(tree(claude)).toEqual(['triage', 'triage/SKILL.md=mine']);
		expect(existsSync(join(agents, 'triage/SKILL.md'))).toBe(true);
		expect(states(report)).toEqual(['Claude Code triage: own', 'Codex triage: new']);
	});

	it('never follows or replaces a link, even one to a folder it wrote', async () => {
		const { server, sync, claude, agents } = setup();
		put(join(claude, 'mine/SKILL.md'), 'mine');
		mkdirSync(agents, { recursive: true });
		symlinkSync(join(claude, 'mine'), join(agents, 'mine'));
		symlinkSync(join(claude, 'triage'), join(agents, 'triage'));
		server.save('mine');
		server.save('triage', 'v1\n');
		await sync();
		server.save('triage', 'v2\n');

		const report = await sync();

		expect(states(report)).toEqual(['Claude Code mine: own', 'Claude Code triage: updated', 'Codex mine: link', 'Codex triage: link']);
		expect(lstatSync(join(agents, 'triage')).isSymbolicLink()).toBe(true);
		expect(text(claude, 'mine/SKILL.md')).toBe('mine');

		server.skills.clear();
		await sync();
		expect(lstatSync(join(agents, 'triage')).isSymbolicLink()).toBe(true);
		expect(text(claude, 'mine/SKILL.md')).toBe('mine');
	});

	it('leaves a plain file of that name alone', async () => {
		const { server, sync, claude } = setup(['claude']);
		put(join(claude, 'triage'), 'a file');
		server.save('triage');
		expect(states(await sync())).toEqual(['Claude Code triage: own']);
		expect(text(claude, 'triage')).toBe('a file');
	});

	it('works in a skills folder that is itself a link, and only once when both tools share it', async () => {
		const { server, sync, home, claude, agents } = setup();
		mkdirSync(join(home, 'dotfiles'));
		mkdirSync(join(home, '.agents'));
		symlinkSync(join(home, 'dotfiles'), claude);
		symlinkSync(join(home, 'dotfiles'), agents);
		server.save('triage');

		const report = await sync();

		expect(report.items.map((i) => i.tool)).toEqual(['Claude Code and Codex']);
		expect(readdirSync(join(home, 'dotfiles'))).toEqual(['triage']);
		expect(lstatSync(claude).isSymbolicLink()).toBe(true);
	});

	it('leaves a skills folder that links to nothing alone', async () => {
		const { server, sync, home, claude } = setup(['claude']);
		symlinkSync(join(home, 'gone'), claude);
		server.save('triage');
		const report = await sync();
		expect(report.changed).toBe(false);
		expect(states(report)).toEqual(['Claude Code triage: failed']);
		expect(existsSync(join(home, 'gone'))).toBe(false);
	});

	it.each([
		['changed', (dir: string) => writeFileSync(join(dir, 'SKILL.md'), 'edited')],
		['added to', (dir: string) => writeFileSync(join(dir, 'notes.md'), 'mine')],
		['given a dotfile', (dir: string) => writeFileSync(join(dir, '.env'), 'mine')],
		['given a picture', (dir: string) => writeFileSync(join(dir, 'a.png'), Buffer.from([0xff, 0xd8, 0]))],
		['given a link', (dir: string) => symlinkSync('/etc/hostname', join(dir, 'link'))],
		['made runnable', (dir: string) => chmodSync(join(dir, 'SKILL.md'), 0o755)]
	])('leaves a synced folder alone once it was %s, whatever the dashboard does next', async (_, edit) => {
		const { server, sync, claude } = setup(['claude']);
		server.save('triage', 'v1\n');
		await sync();
		edit(join(claude, 'triage'));
		const before = tree(claude);

		server.save('triage', 'v2\n');
		expect(states(await sync())).toEqual(['Claude Code triage: edited']);
		server.skills.clear();
		expect(states(await sync())).toEqual(['Claude Code triage: edited']);

		expect(tree(claude)).toEqual(before);
	});

	it('takes an edited folder back once the dashboard has the same text', async () => {
		const { server, sync, claude } = setup(['claude']);
		server.save('triage', 'v1\n');
		await sync();
		put(join(claude, 'triage/SKILL.md'), skillMd('triage', 'v2\n'));
		server.save('triage', 'v2\n');

		expect(states(await sync())).toEqual(['Claude Code triage: same']);
		expect(JSON.parse(text(claude, 'triage', MARKER)).version).toBe(2);
	});

	it.each([
		['missing', (path: string) => rmSync(path)],
		['corrupt', (path: string) => writeFileSync(path, '{"dashboard":')],
		['the wrong shape', (path: string) => writeFileSync(path, '{"dashboard":7}')],
		['a link', (path: string) => (renameSync(path, `${path}.x`), symlinkSync(`${path}.x`, path))]
	])('treats a folder whose marker is %s as theirs', async (_, spoil) => {
		const { server, sync, claude } = setup(['claude']);
		server.save('triage', 'v1\n');
		await sync();
		spoil(join(claude, 'triage', MARKER));
		const before = tree(claude);
		server.save('triage', 'v2\n');
		expect(['Claude Code triage: own', 'Claude Code triage: marker']).toContain(states(await sync())[0]);
		server.skills.clear();
		await sync();
		expect(tree(claude)).toEqual(before);
	});

	it('keeps a folder up to date when the same team is reached by another address', async () => {
		const { server, sync, claude } = setup(['claude']);
		server.save('triage', 'v1\n');
		await sync();
		server.save('triage', 'v2\n');
		expect(states(await sync({ baseUrl: 'http://127.0.0.1:8010' }))).toEqual(['Claude Code triage: updated']);
		expect(text(claude, 'triage/SKILL.md')).toContain('v2');
		server.skills.clear();
		expect(states(await sync())).toEqual(['Claude Code triage: removed']);
	});

	it('follows a skill that was deleted and made again, whose versions carry on', async () => {
		const { server, sync, claude } = setup(['claude']);
		const again = (body: string, version: number) => void (server.save('triage', body).version = version);
		server.save('triage', 'v1\n');
		await sync();
		// Between two syncs, with the same text and then with another.
		server.skills.clear();
		again('v1\n', 3);
		expect(states(await sync())).toEqual(['Claude Code triage: same']);
		expect(JSON.parse(text(claude, `triage/${MARKER}`)).version).toBe(3);
		server.skills.clear();
		again('new\n', 5);
		expect(states(await sync())).toEqual(['Claude Code triage: updated']);
		// And with a sync while it was gone.
		server.skills.clear();
		expect(states(await sync())).toEqual(['Claude Code triage: removed']);
		again('new\n', 7);
		expect(states(await sync())).toEqual(['Claude Code triage: new']);
		put(join(claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
		expect((await sync()).items).toMatchObject([{ state: 'edited', version: 7 }]);
	});

	it("treats a copy the person made of a synced folder as their own", async () => {
		const { server, sync, claude } = setup(['claude']);
		server.save('deploy-api', 'v1\n');
		await sync();
		cpSync(join(claude, 'deploy-api'), join(claude, 'my-deploy'), { recursive: true });
		const copy = tree(join(claude, 'my-deploy'));

		expect(states(await sync())).toEqual(['Claude Code deploy-api: same']);
		server.save('my-deploy', 'shared\n');
		expect(states(await sync())).toEqual(['Claude Code deploy-api: same', 'Claude Code my-deploy: own']);
		server.skills.clear();
		expect(states(await sync())).toEqual(['Claude Code deploy-api: removed']);
		expect(tree(join(claude, 'my-deploy'))).toEqual(copy);
	});

	it.each([
		['this address', {}, 'team-2'],
		['another address', { baseUrl: 'https://other.example.com' }, 'team-2']
	])('leaves a folder synced for another team at %s alone', async (_, other, team) => {
		const { server, sync, claude, options } = setup(['claude']);
		server.save('triage', 'first\n');
		await sync();
		const before = tree(claude);

		const second = new FakeDashboard();
		second.team = team;
		second.save('triage', 'second\n');
		expect(states(await syncSkills({ ...options, ...other, fetch: second.fetch }))).toEqual(['Claude Code triage: other']);
		second.skills.clear();
		expect(states(await syncSkills({ ...options, ...other, fetch: second.fetch }))).toEqual([]);
		expect(tree(claude)).toEqual(before);
	});

	it("gives way to the person's own skill in Codex's older folder, so Codex never lists two", async () => {
		const { server, sync, home, agents } = setup(['codex']);
		server.save('triage');
		await sync();
		put(join(home, '.codex/skills/triage/SKILL.md'), 'mine');
		expect(states(await sync())).toEqual(['Codex triage: own']);
		expect(readdirSync(agents)).toEqual([]);
	});
});

describe('a server that is wrong, old or away', () => {
	const broken: [string, () => Response | Promise<Response>][] = [
		['offline', () => Promise.reject(new TypeError('fetch failed'))],
		['older (404)', () => new Response('Not found', { status: 404 })],
		['refusing the token (401)', () => Response.json({ error: 'unauthorized', skills: [], team: 'team-1' }, { status: 401 })],
		['failing (500) with an empty list', () => Response.json({ team: 'team-1', skills: [] }, { status: 500 })],
		['answering a web page', () => new Response('<html></html>')],
		['answering an empty body', () => new Response('')],
		['answering no team', () => Response.json({ skills: [] })],
		['answering no list', () => Response.json({ team: 'team-1' })],
		['answering nonsense entries', () => Response.json({ team: 'team-1', skills: [7] })],
		['answering 304 to a first question', () => new Response(null, { status: 304 })]
	];
	it.each(broken)('changes nothing when it is %s', async (_, answer) => {
		const { server, sync, home } = setup();
		server.save('triage');
		await sync();
		const before = tree(home);
		server.answer = answer;

		const report = await sync();

		expect(report).toMatchObject({ ok: false, changed: false, problem: expect.any(String) });
		expect(tree(home)).toEqual(before);
	});

	const bad: [string, (s: FakeDashboard) => void][] = [
		['a field that gives it tools', (s) => s.save('triage', '', [], skillMd('triage', 'x', 'allowed-tools: Bash\n'))],
		['a command that runs on load', (s) => s.save('triage', 'Now: !`id`\n')],
		['a path out of the folder', (s) => s.save('triage', 'x', [{ path: '../../evil', content: 'x', executable: false }])],
		['a file that computers make by themselves', (s) => s.save('triage', 'x', [{ path: 'a/Desktop.INI', content: 'x', executable: false }])],
		['another name inside', (s) => s.save('triage', '', [], skillMd('other'))]
	];
	it.each(bad)('skips a skill with %s, keeps the old copy, and still syncs the rest', async (_, spoil) => {
		const { server, sync, home, claude } = setup(['claude']);
		server.save('triage', 'good\n');
		await sync();
		spoil(server);
		server.save('zebra');

		const report = await sync();

		expect(states(report)).toEqual(['Claude Code triage: refused', 'Claude Code zebra: new']);
		expect(report.items[0].why).toBeTruthy();
		expect(text(claude, 'triage/SKILL.md')).toContain('good');
		expect(existsSync(join(home, 'evil'))).toBe(false);
	});

	it('skips a skill whose digest does not match its files', async () => {
		const { server, sync, claude } = setup(['claude']);
		server.save('triage');
		server.answer = (call) =>
			call.path.endsWith('/triage')
				? Response.json({ name: 'triage', description: 'x', version: 1, digest: 'a'.repeat(64), files: [{ path: 'SKILL.md', content: skillMd('triage'), executable: false }] })
				: null;
		expect(states(await sync())).toEqual(['Claude Code triage: refused']);
		expect(existsSync(join(claude, 'triage'))).toBe(false);
	});

	it.each(['../evil', 'synced', 'claude-x', 'UPPER'])('skips the name %j', async (name) => {
		const { server, sync, home } = setup(['claude']);
		server.save(name);
		expect((await sync()).items.map((i) => i.state)).toEqual(['refused']);
		expect(tree(home)).toEqual(['.claude']);
	});

	it('leaves a skill that vanished between the list and the fetch for next time', async () => {
		const { server, sync, claude } = setup(['claude']);
		server.save('triage', 'v1\n');
		await sync();
		server.save('triage', 'v2\n');
		server.answer = (call) => (call.path.endsWith('/triage') ? Response.json({ error: 'not_found' }, { status: 404 }) : null);
		expect(states(await sync())).toEqual(['Claude Code triage: failed']);
		expect(text(claude, 'triage/SKILL.md')).toContain('v1');
	});

	it('never throws for a home it cannot write to', async () => {
		const { server, sync, home, claude } = setup(['claude']);
		server.save('triage');
		mkdirSync(claude);
		chmodSync(claude, 0o555);
		try {
			const report = await sync();
			expect(states(report)).toEqual(['Claude Code triage: failed']);
			expect(report.changed).toBe(false);
		} finally {
			chmodSync(claude, 0o755);
		}
		expect(tree(home)).toEqual(['.claude', '.claude/skills']);
	});

	it('stops at its deadline, keeping whole skills only', async () => {
		const { server, sync, claude } = setup(['claude']);
		for (let i = 0; i < 30; i++) server.save(`skill-${i}`);
		// A clock that only moves when a skill is fetched, so a busy machine changes nothing.
		const started = Date.now();
		let now = started;
		const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
		server.answer = (call) => {
			if (call.path.includes('skill-')) now += 1000;
			return null;
		};
		try {
			expect(await sync({ deadline: started + 20_000 })).toMatchObject({ ok: false, again: true });
		} finally {
			clock.mockRestore();
		}
		expect(now).toBeLessThan(started + 20_000);
		// Slow to fetch, but not in vain: with only short syncs, the library still gets here in the end.
		expect(readdirSync(claude).length).toBeGreaterThan(5);
		expect(readdirSync(claude).length).toBeLessThan(20);
		for (const name of readdirSync(claude)) expect(existsSync(join(claude, name, MARKER))).toBe(true);
		server.answer = null;
		await sync();
		expect(readdirSync(claude)).toHaveLength(30);
	});

	it('gives up on a server that never answers', async () => {
		const { sync } = setup(['claude']);
		const hang = ((_: string, init: RequestInit) =>
			new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof globalThis.fetch;
		expect(await sync({ fetch: hang, deadline: Date.now() + 80 })).toMatchObject({ ok: false, changed: false });
	});
});

describe('a dashboard that says to slow down (429)', () => {
	const slow = (headers?: Record<string, string>) => Response.json({ error: 'rate_limited' }, { status: 429, headers });

	it('keeps what it got, asks for no more, and says when to try again', async () => {
		const { server, sync, claude } = setup(['claude']);
		for (let i = 0; i < 30; i++) server.save(`skill-${i}`);
		let left = 10;
		server.answer = (call) => (call.path.includes('skill-') && --left < 0 ? slow({ 'retry-after': '7' }) : null);

		const report = await sync();

		expect(report).toMatchObject({ ok: false, again: true, changed: true, retryMs: 7000 });
		expect(readdirSync(claude)).toHaveLength(10);
		expect(report.items.filter((i) => i.state === 'busy')).toHaveLength(20);
		expect(server.calls.length).toBeLessThan(20);
		expect(describeSync(report)).toMatch(/10 new, 20 still to come.*pause.*skills sync/);
		server.answer = null;
		expect(await sync()).toMatchObject({ ok: true, again: false });
		expect(readdirSync(claude)).toHaveLength(30);
	});

	it.each([
		['nothing', undefined, 60_000, 60_000],
		['nonsense', 'soon', 60_000, 60_000],
		['0', '0', 1000, 1000],
		['a year', '31536000', 600_000, 600_000],
		['a date', new Date(Date.now() + 30_000).toUTCString(), 20_000, 31_000]
	])('waits a sensible time when Retry-After is %s', async (_, value, least, most) => {
		const { server, sync } = setup(['claude']);
		server.answer = () => slow(value === undefined ? undefined : { 'retry-after': value });
		const report = await sync();
		expect(report).toMatchObject({ ok: false, again: true, changed: false, problem: expect.stringContaining('pause') });
		expect(report.retryMs).toBeGreaterThanOrEqual(least);
		expect(report.retryMs).toBeLessThanOrEqual(most);
	});

	it('is waited out by a running session, even when another skill changes', async () => {
		const { server, options, claude } = setup(['claude']);
		for (let i = 0; i < 5; i++) server.save(`skill-${i}`);
		server.answer = (call) => (call.path.endsWith('skill-4') ? slow({ 'retry-after': '1' }) : null);
		const keeper = keepSkillsSynced({ ...options, settleMs: 1, everyMs: 60_000 });
		await vi.waitFor(() => expect(existsSync(join(claude, 'skill-3', MARKER))).toBe(true));
		await new Promise((r) => setTimeout(r, 50));
		const asked = server.calls.length;
		server.answer = null;
		keeper.changed();
		await new Promise((r) => setTimeout(r, 300));
		expect(server.calls.length).toBe(asked);
		await vi.waitFor(() => expect(existsSync(join(claude, 'skill-4', MARKER))).toBe(true), 2000);
		keeper.stop();
	});
});

describe('several sessions, and one that died', () => {
	it('two syncs at once leave one whole copy', async () => {
		const { server, sync, claude, agents } = setup();
		for (let i = 0; i < 12; i++) server.save(`skill-${i}`, 'v1\n', [{ path: 'a/b.md', content: 'x', executable: false }]);
		await Promise.all([sync({ lockWaitMs: 2000 }), sync({ lockWaitMs: 2000 }), sync({ lockWaitMs: 2000 })]);
		for (const dir of [claude, agents]) {
			expect(readdirSync(dir)).toHaveLength(12);
			for (const name of readdirSync(dir)) expect(tree(join(dir, name))).toHaveLength(4);
		}
		expect(await sync()).toMatchObject({ ok: true, changed: false });
	});

	it('does not undo what another session wrote after this one read the list', async () => {
		const { server, sync, claude } = setup(['claude']);
		server.save('triage', 'v1\n');
		await sync();
		const old = server.skills.get('triage')!;
		// This session hears the old list, and while it does, another one syncs version 2.
		let first = true;
		server.answer = async (call) => {
			if (!first || call.path !== '/api/agent/skills') return null;
			first = false;
			server.save('triage', 'v2\n');
			await sync();
			return Response.json({ team: 'team-1', skills: [{ name: 'triage', description: old.description, version: 0, digest: 'b'.repeat(64) }] });
		};
		const report = await sync();
		expect(report.again).toBe(true);
		expect(text(claude, 'triage/SKILL.md')).toContain('v2');
	});

	it('waits for a live lock and then leaves the work to its holder', async () => {
		const { server, sync, claude } = setup(['claude']);
		server.save('triage');
		put(join(claude, WORK, 'lock'), 'someone');
		const report = await sync();
		expect(report).toMatchObject({ changed: false, again: true });
		expect(existsSync(join(claude, 'triage'))).toBe(false);
		expect(text(claude, WORK, 'lock')).toBe('someone');
	});

	it.each([
		['old', -120_000],
		['dated in the future', 24 * 3600_000]
	])('takes over a lock that is %s', async (_, off) => {
		const { server, sync, claude } = setup(['claude']);
		server.save('triage');
		const lock = join(claude, WORK, 'lock');
		put(lock, 'someone');
		utimesSync(lock, new Date(Date.now() + off), new Date(Date.now() + off));
		expect((await sync()).changed).toBe(true);
		expect(readdirSync(claude)).toEqual(['triage']);
	});

	it('clears up a half-written skill left by a crash', async () => {
		const { server, sync, claude } = setup(['claude']);
		server.save('triage', 'v1\n');
		put(join(claude, WORK, 'new-dead/triage/SKILL.md'), 'half');
		await sync();
		expect(readdirSync(claude)).toEqual(['triage']);
		expect(text(claude, 'triage/SKILL.md')).toContain('v1');
	});

	it('puts back a folder that was set aside when the crash came', async () => {
		const { server, sync, claude } = setup(['claude']);
		server.save('triage', 'v1\n');
		await sync();
		writeFileSync(join(claude, 'triage/SKILL.md'), 'edited just then');
		mkdirSync(join(claude, WORK, 'old-dead'), { recursive: true });
		renameSync(join(claude, 'triage'), join(claude, WORK, 'old-dead/triage'));
		server.save('triage', 'v2\n');

		await sync();
		await sync();

		expect(text(claude, 'triage/SKILL.md')).toBe('edited just then');
		expect(readdirSync(claude)).toEqual(['triage']);
	});

	it('does not work through a link planted where its own work folder goes', async () => {
		const { server, sync, claude, home } = setup(['claude']);
		server.save('triage');
		put(join(home, 'precious/old-x/keep/file'), 'keep');
		mkdirSync(claude);
		symlinkSync(join(home, 'precious'), join(claude, WORK));
		expect(states(await sync())).toEqual(['Claude Code triage: failed']);
		expect(tree(join(home, 'precious'))).toContain('old-x/keep/file=keep');
	});
});

describe('keeping in step for a whole session', () => {
	const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

	it('syncs at the start, and once for several events close together', async () => {
		const { server, options, claude } = setup(['claude']);
		server.save('triage', 'v1\n');
		const keeper = keepSkillsSynced({ ...options, settleMs: 20, everyMs: 60_000 });
		await vi.waitFor(() => expect(text(claude, 'triage/SKILL.md')).toContain('v1'));
		await pause(30);
		server.calls = [];
		server.save('triage', 'v2\n');
		for (let i = 0; i < 5; i++) keeper.changed();
		await vi.waitFor(() => expect(text(claude, 'triage/SKILL.md')).toContain('v2'));
		await pause(60);
		expect(server.asked('GET', '/api/agent/skills')).toBe(1);
		keeper.stop();
	});

	it('syncs on its own now and then, asking cheaply, and stops when told', async () => {
		const { server, options, claude } = setup(['claude']);
		server.save('triage');
		const keeper = keepSkillsSynced({ ...options, settleMs: 1, everyMs: 25 });
		await vi.waitFor(() => expect(server.asked('GET', '/api/agent/skills')).toBeGreaterThan(2));
		expect(server.calls.at(-1)!.headers['if-none-match']).toBeTruthy();
		// An unchanged list still puts back a folder that went missing.
		rmSync(join(claude, 'triage'), { recursive: true });
		await vi.waitFor(() => expect(existsSync(join(claude, 'triage/SKILL.md'))).toBe(true));
		keeper.stop();
		await pause(30);
		const asked = server.calls.length;
		keeper.changed();
		await pause(60);
		expect(server.calls.length).toBe(asked);
	});

	it('says a problem once, to the log only, and carries on', async () => {
		const { server, options } = setup(['claude']);
		server.answer = () => new Response('no', { status: 500 });
		const log = vi.fn();
		const out = vi.spyOn(process.stdout, 'write');
		const keeper = keepSkillsSynced({ ...options, settleMs: 1, everyMs: 10, log });
		await vi.waitFor(() => expect(server.calls.length).toBeGreaterThan(3));
		keeper.stop();
		expect(log).toHaveBeenCalledTimes(1);
		expect(out).not.toHaveBeenCalled();
		out.mockRestore();
	});

	it('does nothing while off, and starts when switched back on', async () => {
		const { server, options, env } = setup(['claude']);
		setSkillsOff(env, true);
		const keeper = keepSkillsSynced({ ...options, settleMs: 1, everyMs: 10 });
		await pause(50);
		expect(server.calls).toEqual([]);
		setSkillsOff(env, false);
		await vi.waitFor(() => expect(server.calls.length).toBeGreaterThan(0));
		keeper.stop();
	});

	it('is off by the option, by the environment, or by the saved switch', () => {
		const { env } = setup();
		expect(skillsOff(env)).toBe(false);
		expect(skillsOff({ ...env, AGENT_DASHBOARD_SKILLS: 'OFF' })).toBe(true);
		expect(skillsOff({ ...env, CLAUDE_PLUGIN_OPTION_SKILLS: 'off' })).toBe(true);
		setSkillsOff(env, true);
		expect(skillsOff(env)).toBe(true);
		expect(skillsOff({ ...env, AGENT_DASHBOARD_SKILLS: 'auto' })).toBe(true);
		setSkillsOff(env, false);
		expect(skillsOff(env)).toBe(false);
	});
});

describe('status', () => {
	it('says how each skill stands, and writes nothing', async () => {
		const { server, sync, options, home, claude } = setup(['claude']);
		for (const name of ['edited', 'fine', 'mine', 'stale']) if (name !== 'mine') server.save(name);
		await sync();
		put(join(claude, 'edited/SKILL.md'), 'changed');
		put(join(claude, 'mine/SKILL.md'), 'mine');
		server.save('mine');
		server.save('stale', 'v2\n');
		server.save('bad', 'Now: !`id`\n');
		const before = tree(home);

		const out = describeStatus(await syncSkills({ ...options, dryRun: true }));

		expect(tree(home)).toEqual(before);
		expect(out).toMatch(/^fine \(version 1\): Claude Code up to date$/m);
		expect(out).toMatch(/^stale \(version 2\): Claude Code .*sync/m);
		expect(out).toMatch(/^mine .*your own skill/m);
		expect(out).toMatch(/^edited .*skills push edited/m);
		expect(out).toMatch(/^bad .*runs as the skill loads/m);
	});

	it('is plain when nothing is shared, no tool is here, or the dashboard has no library', async () => {
		const { server, sync, options } = setup(['claude']);
		expect(describeStatus(await sync({ dryRun: true }))).toMatch(/no shared skills/i);
		expect(describeStatus(await syncSkills({ ...options, env: fakeHome([]).env, dryRun: true }))).toMatch(/neither/i);
		server.answer = () => new Response('', { status: 404 });
		expect(describeSync(await sync())).toMatch(/no shared skills yet/i);
	});

	it('sums a sync up in a line', async () => {
		const { server, sync } = setup(['claude']);
		server.save('a');
		server.save('b');
		expect(describeSync(await sync())).toBe('Shared skills: 2 new.');
		expect(describeSync(await sync())).toBe('Shared skills: 2, all up to date.');
	});
});

describe('push', () => {
	const push = (s: ReturnType<typeof setup>, what: string, note?: string) => pushSkill({ ...s.options, what, note, cwd: s.home });

	it('shares an own skill, and leaves the folder as it is', async () => {
		const s = setup();
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
		put(join(s.claude, 'triage/run.sh'), 'x', 0o755);
		const before = tree(s.claude);

		const out = await push(s, 'triage', 'first go');

		expect(out).toMatchObject({ ok: true, text: expect.stringMatching(/version 1[\s\S]*stays yours/) });
		const sent = s.server.calls.find((c) => c.method === 'PUT')!;
		expect(sent.path).toBe('/api/agent/skills/triage');
		expect(sent.body).toEqual({
			baseVersion: null,
			note: 'first go',
			files: [
				{ path: 'SKILL.md', content: skillMd('triage', 'mine\n'), executable: false },
				{ path: 'run.sh', content: 'x', executable: true }
			]
		});
		expect(tree(s.claude)).toEqual(before);
		// The other tool gets the shared copy.
		expect(existsSync(join(s.agents, 'triage', MARKER))).toBe(true);
	});

	it('sends an edited synced skill back with the version it came from, and follows it again', async () => {
		const s = setup();
		s.server.save('triage', 'v1\n');
		await s.sync();
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'better\n'));

		const out = await push(s, 'triage');

		expect(out).toMatchObject({ ok: true, text: expect.stringContaining('version 2') });
		expect(s.server.calls.find((c) => c.method === 'PUT')!.body).toMatchObject({ baseVersion: 1 });
		expect(JSON.parse(text(s.claude, 'triage', MARKER)).version).toBe(2);
		expect(text(s.agents, 'triage/SKILL.md')).toContain('better');
		expect(await s.sync()).toMatchObject({ changed: false });
	});

	it('refuses an edit of a skill that is switched off or deleted, and keeps it', async () => {
		for (const gone of ['off', 'deleted']) {
			const s = setup(['claude']);
			s.server.save('triage', 'v1\n');
			await s.sync();
			put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
			if (gone === 'off') s.server.off.add('triage');
			else s.server.skills.delete('triage');
			const before = tree(s.claude);

			expect(await push(s, 'triage')).toMatchObject({ ok: false, text: expect.stringMatching(/switched off or deleted/) });
			expect(s.server.asked('PUT')).toBe(0);
			await s.sync();
			expect(tree(s.claude)).toEqual(before);
			expect(text(s.claude, 'triage/SKILL.md')).toContain('mine');
		}
	});

	const gone = {
		'switched off': (s: ReturnType<typeof setup>) => void s.server.off.add('triage'),
		deleted: (s: ReturnType<typeof setup>) => void s.server.skills.delete('triage'),
		'deleted and made again': (s: ReturnType<typeof setup>) => {
			s.server.skills.delete('triage');
			s.server.save('triage', 'theirs\n').version = 7;
		}
	};
	const kept = {
		'in place': () => {},
		'in place, with syncing off': (s: ReturnType<typeof setup>) => setSkillsOff(s.env, true),
		'in place, with a git repo in it': (s: ReturnType<typeof setup>) => put(join(s.claude, 'triage/.git/HEAD'), 'x'),
		elsewhere: (s: ReturnType<typeof setup>) => {
			mkdirSync(join(s.home, 'work'));
			renameSync(join(s.claude, 'triage'), join(s.home, 'work/triage'));
		}
	};
	it.each(Object.keys(gone).flatMap((how) => Object.keys(kept).map((where) => [how, where] as [keyof typeof gone, keyof typeof kept])))(
		'never loses the text when the skill is %s at any moment of the push (folder %s)',
		async (how, where) => {
			let last = 0;
			for (let at = 1; ; at++) {
				const s = setup(['claude']);
				s.server.save('triage', 'v1\n');
				await s.sync();
				put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
				kept[where](s);
				const folder = where === 'elsewhere' ? join(s.home, 'work/triage') : join(s.claude, 'triage');
				let asked = 0;
				s.server.answer = () => {
					if (++asked === at) gone[how](s);
					return null;
				};
				const out = await push(s, where === 'elsewhere' ? './work/triage' : 'triage');
				expect(existsSync(folder) && text(folder, 'SKILL.md'), `request ${at}: ${out.text}`).toContain('mine');
				if (asked < at) break;
				expect(out.text, `request ${at}`).not.toMatch(/follows/);
				// Nor does the next sync take it, or the next push pass for an edit of theirs.
				expect(JSON.parse(text(folder, MARKER)).version, `request ${at}`).toBe(1);
				setSkillsOff(s.env, false);
				await s.sync();
				expect(text(folder, 'SKILL.md'), `request ${at}, then a sync`).toContain('mine');
				last = at;
			}
			// The list, the save, and the list again.
			expect(last).toBeGreaterThanOrEqual(3);
		}
	);

	it('treats a skill deleted and made again as somebody else\'s newer one', async () => {
		const s = setup(['claude']);
		s.server.save('triage', 'v1\n');
		await s.sync();
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
		s.server.skills.clear();
		s.server.save('triage', 'theirs\n').version = 3;
		const before = tree(s.claude);

		expect(await push(s, 'triage')).toMatchObject({ ok: false, text: expect.stringMatching(/since version 1 \(it is at version 3\)[\s\S]*[Mm]ove/) });

		expect(s.server.skills.get('triage')).toMatchObject({ version: 3 });
		expect(tree(s.claude)).toEqual(before);
		expect(text(s.claude, 'triage/SKILL.md')).toContain('mine');
	});

	it('does not claim that a folder with a git repo in it follows the shared one, and still notes what it sent', async () => {
		const s = setup(['claude']);
		s.server.save('triage', 'v1\n');
		await s.sync();
		put(join(s.claude, 'triage/.git/HEAD'), 'x');
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'one\n'));
		const out = await push(s, 'triage');
		expect(out).toMatchObject({ ok: true, text: expect.stringMatching(/version 2[\s\S]*won't reach[\s\S]*\.git/) });
		expect(out.text).not.toMatch(/follows/);
		expect(states(await s.sync())).toEqual(['Claude Code triage: edited']);
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'two\n'));
		expect(await push(s, 'triage')).toMatchObject({ ok: true, text: expect.stringContaining('version 3') });
	});

	it.each(['in place', 'in place, with syncing off', 'elsewhere'] as const)('keeps the list of run files a disk without run bits needs (folder %s)', async (where) => {
		const s = setup(['claude']);
		s.server.save('triage', 'v1\n', [{ path: 'run.sh', content: 'x', executable: true }]);
		await s.sync();
		const marker = JSON.parse(text(s.claude, 'triage', MARKER));
		put(join(s.claude, 'triage', MARKER), JSON.stringify({ ...marker, executable: ['run.sh'] }));
		chmodSync(join(s.claude, 'triage/run.sh'), 0o644);
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
		kept[where](s);
		const folder = where === 'elsewhere' ? join(s.home, 'work/triage') : join(s.claude, 'triage');

		expect(await push(s, where === 'elsewhere' ? './work/triage' : 'triage')).toMatchObject({ ok: true });

		expect(JSON.parse(text(folder, MARKER))).toMatchObject({ version: 2, executable: ['run.sh'] });
		expect(s.server.skills.get('triage')!.files.find((f) => f.path === 'run.sh')).toMatchObject({ executable: true });
	});

	it('leaves the marker to whoever holds the lock', async () => {
		const s = setup(['claude']);
		s.server.save('triage', 'v1\n');
		await s.sync();
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
		put(join(s.claude, WORK, 'lock'), 'another');
		const out = await push(s, 'triage');
		expect(out).toMatchObject({ ok: true, text: expect.stringContaining('version 2') });
		expect(out.text).not.toMatch(/follows/);
		expect(JSON.parse(text(s.claude, 'triage', MARKER)).version).toBe(1);
		rmSync(join(s.claude, WORK), { recursive: true });
		await s.sync();
		expect(JSON.parse(text(s.claude, 'triage', MARKER)).version).toBe(2);
	});

	it('goes by the version the dashboard gives a new skill, whatever it is', async () => {
		const s = setup(['claude']);
		put(join(s.claude, 'mine/SKILL.md'), skillMd('mine'));
		s.server.answer = (call) => (call.method === 'PUT' ? Response.json({ name: 'mine', version: 4, digest: 'x' }, { status: 201 }) : null);
		expect(await push(s, 'mine')).toMatchObject({ ok: true, text: expect.stringContaining('Shared mine as version 4.') });
	});

	it('sends a renamed copy of a synced skill as a new one', async () => {
		const s = setup(['claude']);
		s.server.save('deploy-api', 'v1\n');
		s.server.save('deploy-api', 'v2\n');
		await s.sync();
		cpSync(join(s.claude, 'deploy-api'), join(s.claude, 'my-deploy'), { recursive: true });
		put(join(s.claude, 'my-deploy/SKILL.md'), skillMd('my-deploy', 'mine\n'));

		expect(await push(s, 'my-deploy')).toMatchObject({ ok: true, text: expect.stringMatching(/version 1[\s\S]*stays yours/) });
		expect(s.server.calls.find((c) => c.method === 'PUT')!.body!.baseVersion).toBe(null);
	});

	it('says how to rename a shared skill rather than guessing', async () => {
		const s = setup(['claude']);
		s.server.save('deploy-api');
		await s.sync();
		put(join(s.claude, 'deploy-api/SKILL.md'), skillMd('my-deploy'));
		expect(await push(s, 'deploy-api')).toMatchObject({ ok: false, text: expect.stringMatching(/copy the folder[\s\S]*my-deploy/) });
		expect(s.server.asked('PUT')).toBe(0);
	});

	it('sends edits while syncing is off, twice, without claiming the folder follows the shared one', async () => {
		const s = setup();
		s.server.save('triage', 'v1\n');
		s.server.save('other', 'v1\n');
		await s.sync();
		s.server.save('other', 'v2\n');
		setSkillsOff(s.env, true);
		for (const [body, version] of [['one\n', 2], ['two\n', 3]] as const) {
			put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', body));
			const out = await push(s, 'triage');
			expect(out).toMatchObject({ ok: true, text: expect.stringContaining(`version ${version}`) });
			expect(out.text).toMatch(/off/);
			expect(out.text).not.toMatch(/follows/);
		}
		// Nothing else moved: syncing is off.
		expect(text(s.agents, 'triage/SKILL.md')).toContain('v1');
		expect(text(s.claude, 'other/SKILL.md')).toContain('v1');
	});

	it('does not claim that a copy kept elsewhere follows the shared one', async () => {
		const s = setup(['claude']);
		s.server.save('triage', 'v1\n');
		await s.sync();
		cpSync(join(s.claude, 'triage'), join(s.home, 'work/triage'), { recursive: true });
		put(join(s.home, 'work/triage/SKILL.md'), skillMd('triage', 'better\n'));
		const out = await push(s, './work/triage');
		expect(out).toMatchObject({ ok: true, text: expect.stringContaining('version 2') });
		expect(out.text).not.toMatch(/follows/);
	});

	it('takes a folder anywhere, named by its SKILL.md', async () => {
		const s = setup(['claude']);
		put(join(s.home, 'work/my-folder/SKILL.md'), skillMd('triage'));
		put(join(s.home, 'work/my-folder/.git/config'), 'x');
		expect(await push(s, './work/my-folder')).toMatchObject({ ok: true });
		expect(s.server.skills.get('triage')!.files.map((f) => f.path)).toEqual(['SKILL.md']);
	});

	it('names every refused field, and sends nothing', async () => {
		const s = setup(['claude']);
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'x', 'allowed-tools: Bash\nmodel: big\n'));
		expect(await push(s, 'triage')).toMatchObject({ ok: false, text: expect.stringMatching(/allowed-tools, model/) });
		expect(s.server.asked('PUT')).toBe(0);
	});

	it('refuses links, dotfiles and files that are not text, by name', async () => {
		const s = setup(['claude']);
		const at = (name: string) => join(s.claude, 'triage', name);
		put(at('SKILL.md'), skillMd('triage'));
		symlinkSync('/etc/hostname', at('host'));
		expect((await push(s, 'triage')).text).toContain('host');
		rmSync(at('host'));
		put(at('.env'), 'KEY=1');
		expect((await push(s, 'triage')).text).toContain('.env');
		rmSync(at('.env'));
		writeFileSync(at('a.png'), Buffer.from([0xff, 0xd8]));
		expect((await push(s, 'triage')).text).toContain('a.png');
		expect(s.server.calls).toEqual([]);
	});

	it('says what to do when someone saved a newer version', async () => {
		const s = setup(['claude']);
		s.server.save('triage', 'v1\n');
		await s.sync();
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
		s.server.save('triage', 'theirs\n');
		const before = tree(s.claude);

		const out = await push(s, 'triage');

		expect(out.ok).toBe(false);
		expect(out.text).toMatch(/version 2/);
		expect(tree(s.claude)).toEqual(before);

		// And doing what it says works.
		expect(out.text).toMatch(/[Mm]ove .* outside .*skills sync.*make your change.*push/s);
		renameSync(join(s.claude, 'triage'), join(s.home, 'kept'));
		await s.sync();
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'theirs\nmine\n'));
		expect(await push(s, 'triage')).toMatchObject({ ok: true, text: expect.stringContaining('version 3') });
	});

	it('says so when the name is taken by a skill it did not come from', async () => {
		const s = setup(['claude']);
		s.server.save('triage', 'theirs\n');
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
		expect(await push(s, 'triage')).toMatchObject({ ok: false, text: expect.stringMatching(/already[\s\S]*version 1/) });
	});

	it('has nothing to do for an unedited synced skill', async () => {
		const s = setup();
		s.server.save('triage');
		await s.sync();
		expect(await push(s, 'triage')).toMatchObject({ ok: true, text: expect.stringMatching(/nothing to send/i) });
		expect(s.server.asked('PUT')).toBe(0);
	});

	it('asks which one when the two tools hold different own copies, and takes a link as what it points to', async () => {
		const s = setup();
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'one\n'));
		put(join(s.agents, 'triage/SKILL.md'), skillMd('triage', 'two\n'));
		const out = await push(s, 'triage');
		expect(out.ok).toBe(false);
		expect(out.text).toContain(join(s.claude, 'triage'));
		expect(out.text).toContain(join(s.agents, 'triage'));

		rmSync(join(s.agents, 'triage'), { recursive: true });
		symlinkSync(join(s.claude, 'triage'), join(s.agents, 'triage'));
		expect(await push(s, 'triage')).toMatchObject({ ok: true });
	});

	it("won't pass one team's skill on to another by accident", async () => {
		const s = setup(['claude']);
		s.server.save('triage', 'v1\n');
		await s.sync();
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'edited\n'));
		s.server.team = 'team-2';
		expect(await push(s, 'triage')).toMatchObject({ ok: false, text: expect.stringMatching(/another/) });
		expect(s.server.asked('PUT')).toBe(0);
	});

	it('is plain about a skill that is not there, an older dashboard, and a refusal', async () => {
		const s = setup(['claude']);
		expect(await push(s, 'nope')).toMatchObject({ ok: false, text: expect.stringMatching(/no skill called nope/i) });
		put(join(s.claude, 'triage/SKILL.md'), skillMd('triage'));
		s.server.answer = (c) => (c.method === 'PUT' ? Response.json({ error: 'invalid_argument', message: 'too\nmany skills' }, { status: 400 }) : null);
		expect(await push(s, 'triage')).toMatchObject({ ok: false, text: expect.stringContaining('too many skills') });
		s.server.answer = () => new Response('', { status: 404 });
		expect(await push(s, 'triage')).toMatchObject({ ok: false, text: expect.stringMatching(/no shared skills yet/i) });
	});
});
