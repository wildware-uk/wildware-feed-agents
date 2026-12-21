import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MARKER, pushSkill, setSkillsOff, syncSkills, WORK, type SyncOptions } from './skills';
import { fakeHome, FakeDashboard, put, skillMd, text, tree, URL_ } from './skills-fake';

/**
 * A sync that is slow, or stopped dead part way (a laptop asleep) while another session takes
 * over. [disk.before] runs ahead of each step the engine takes on disk.
 */
const disk = vi.hoisted(() => ({ before: null as null | ((step: string, path: string) => void) }));
vi.mock('node:fs', async (original) => {
	const real = await original<typeof import('node:fs')>();
	const watched = Object.fromEntries(
		(['mkdirSync', 'openSync', 'writeFileSync', 'renameSync', 'rmSync', 'readdirSync'] as const).map((step) => [
			step,
			(...args: unknown[]) => {
				disk.before?.(step, String(args[0]));
				return (real[step] as (...a: unknown[]) => unknown)(...args);
			}
		])
	);
	return { ...real, ...watched };
});
afterEach(() => void (disk.before = null));

function setup(tools: ('claude' | 'codex')[] = ['claude']) {
	const at = fakeHome(tools);
	const server = new FakeDashboard();
	const options: SyncOptions = { baseUrl: URL_, token: 't', env: at.env, fetch: server.fetch, lockWaitMs: 60 };
	return { ...at, server, options, sync: (more: Partial<SyncOptions> = {}) => syncSkills({ ...options, ...more }) };
}
const extra = Array.from({ length: 4 }, (_, i) => ({ path: `d${i}/ref.md`, content: `${i}`, executable: false }));
const long = () => new Date(Date.now() - 120_000);

describe('a session frozen part way, whose lock was taken over', () => {
	/** What the session that took over does: tidy up after the dead one, then write its own whole copy. */
	function takeOver(claude: string, good: string, finished: boolean) {
		const work = join(claude, WORK);
		for (const run of readdirSync(work)) {
			if (run.startsWith('old-') && existsSync(join(work, run, 'triage')) && !existsSync(join(claude, 'triage'))) {
				renameSync(join(work, run, 'triage'), join(claude, 'triage'));
			}
			rmSync(join(work, run), { recursive: true, force: true });
		}
		rmSync(join(claude, 'triage'), { recursive: true, force: true });
		cpSync(good, join(claude, 'triage'), { recursive: true });
		if (finished) rmSync(work, { recursive: true });
		else writeFileSync(join(work, 'lock'), 'another');
	}

	it.each([
		['a first copy', false, true],
		['a first copy', false, false],
		['an update', true, true],
		['an update', true, false]
	])('never leaves half of %s behind, wherever it froze (had one: %s, other finished: %s)', async (_, update, finished) => {
		const other = setup();
		other.server.save('triage', 'v1\n', extra);
		other.server.save('triage', 'v2\n', extra);
		await other.sync();
		const good = join(other.claude, 'triage');
		const whole = tree(good);

		let frozeAt = 0;
		for (let stop = 1; ; stop++) {
			const { server, sync, claude } = setup();
			server.save('triage', 'v1\n', extra);
			if (update) await sync();
			server.save('triage', 'v2\n', extra);

			let step = 0;
			let froze = '';
			disk.before = (what, path) => {
				if (!path.includes(`${WORK}/`) && !path.endsWith('/triage')) return;
				if (!existsSync(join(claude, WORK, 'lock')) || ++step !== stop) return;
				disk.before = null;
				froze = `${what} ${path}`;
				takeOver(claude, good, finished);
			};
			await sync();
			disk.before = null;
			if (!froze) break;
			frozeAt = stop;

			expect(tree(join(claude, 'triage')), froze).toEqual(whole);
			rmSync(join(claude, WORK), { recursive: true, force: true });
			expect((await sync()).items.map((i) => i.state), froze).toEqual(['same']);
			expect(readdirSync(claude), froze).toEqual(['triage']);
		}
		expect(frozeAt).toBeGreaterThan(10);
	});

	it('does not put a copy in place that is missing a file', async () => {
		const { server, sync, claude } = setup();
		server.save('triage', 'v1\n', extra);
		disk.before = (what, path) => {
			if (what === 'openSync' && path.endsWith(MARKER)) rmSync(join(path, '../d2'), { recursive: true });
		};
		expect((await sync()).items.map((i) => i.state)).toEqual(['failed']);
		expect(existsSync(join(claude, 'triage'))).toBe(false);
		disk.before = null;
		expect((await sync()).items.map((i) => i.state)).toEqual(['new']);
	});
});

describe('a session whose lock was just taken over', () => {
	const cases: Record<string, (s: ReturnType<typeof setup>) => Promise<() => Promise<unknown>>> = {
		'a first copy': async (s) => {
			s.server.save('triage', 'v1\n');
			return s.sync;
		},
		'an update': async (s) => {
			s.server.save('triage', 'v1\n');
			await s.sync();
			s.server.save('triage', 'v2\n');
			return s.sync;
		},
		'a new version of the same text': async (s) => {
			s.server.save('triage', 'v1\n');
			await s.sync();
			s.server.save('triage', 'v1\n');
			return s.sync;
		},
		'a removal': async (s) => {
			s.server.save('triage', 'v1\n');
			await s.sync();
			s.server.skills.clear();
			return s.sync;
		},
		'the note a push leaves': async (s) => {
			s.server.save('triage', 'v1\n');
			await s.sync();
			put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
			setSkillsOff(s.env, true);
			return () => pushSkill({ ...s.options, what: 'triage', cwd: s.home });
		}
	};

	// The new holder has done nothing yet, so only the check of the lock can stop this one.
	it.each(Object.keys(cases))('changes nothing more: %s', async (name) => {
		let lostAt = 0;
		for (let stop = 1; ; stop++) {
			const s = setup();
			const go = await cases[name](s);
			const lock = join(s.claude, WORK, 'lock');
			let step = 0;
			let lost = '';
			const after: string[] = [];
			disk.before = (what, path) => {
				if (!path.startsWith(s.claude) || (!lost && !existsSync(lock))) return;
				// Putting back what it had set aside is the one thing left to do.
				if (lost && what !== 'mkdirSync' && what !== 'readdirSync' && !path.includes(`${WORK}/`)) after.push(`${what} ${path}`);
				if (lost && what === 'renameSync' && path.includes(`${WORK}/new-`)) after.push(`${what} ${path}`);
				if (lost || ++step !== stop) return;
				lost = `${what} ${path}`;
				// A rename was checked the moment before: nothing can be closer than that.
				if (what === 'renameSync') lost = 'too late';
				else {
					const hook = disk.before;
					disk.before = null;
					writeFileSync(lock, 'another');
					disk.before = hook;
				}
			};
			await go();
			disk.before = null;
			if (!lost) break;
			lostAt = stop;
			if (lost !== 'too late') expect(after, `lost before: ${lost}`).toEqual([]);
		}
		expect(lostAt).toBeGreaterThan(4);
	});

	it('does not make its work folders again once they are gone', async () => {
		for (const gone of ['new-', 'old-']) {
			const { server, sync, claude } = setup();
			for (const body of ['v1\n', 'v2\n']) {
				server.save('a', body);
				server.save('b', body);
				if (body === 'v1\n') await sync();
			}
			disk.before = (what, path) => {
				// The last look at b, with the lock held, before anything is written for it.
				const work = join(claude, WORK);
				if (what !== 'readdirSync' || !path.startsWith(join(claude, 'b')) || !existsSync(join(work, 'lock'))) return;
				disk.before = null;
				for (const run of readdirSync(work)) if (run.startsWith(gone)) rmSync(join(work, run), { recursive: true });
			};
			expect((await sync()).items.map((i) => i.state), gone).toEqual(['updated', 'failed']);
			disk.before = null;
			expect(text(claude, 'b/SKILL.md'), gone).toContain('v1');
			expect((await sync()).items.map((i) => i.state), gone).toEqual(['same', 'updated']);
		}
	});
});

describe('a session killed while it deleted an old copy', () => {
	/** Dies with one file of the copy gone. Nothing after that reaches the disk. */
	function dieDeleting(claude: string) {
		let dead = false;
		disk.before = (what, path) => {
			if (!dead && what === 'rmSync' && path.includes(`${WORK}/`) && existsSync(join(path, 'SKILL.md'))) {
				dead = true;
				const hook = disk.before;
				disk.before = null;
				rmSync(join(path, 'SKILL.md'));
				disk.before = hook;
			}
			if (dead) throw new Error('dead');
		};
		return () => {
			disk.before = null;
			expect(dead).toBe(true);
			utimesSync(join(claude, WORK, 'lock'), long(), long());
		};
	}

	it('leaves nothing that comes back as a skill of theirs, after a removal', async () => {
		const { server, sync, claude } = setup();
		server.save('triage', 'v1\n', extra);
		await sync();
		server.skills.clear();
		const died = dieDeleting(claude);
		await sync();
		died();
		for (let i = 0; i < 2; i++) await sync();
		expect(readdirSync(claude)).toEqual([]);
	});

	it('nor after an update, or while tidying up after another one', async () => {
		const { server, sync, claude } = setup();
		server.save('triage', 'v1\n', extra);
		await sync();
		cpSync(join(claude, 'triage'), join(claude, WORK, 'old-dead/triage'), { recursive: true });
		let died = dieDeleting(claude);
		await sync();
		died();
		server.save('triage', 'v2\n', extra);
		await sync();
		server.save('triage', 'v3\n', extra);
		died = dieDeleting(claude);
		await sync();
		died();
		server.skills.clear();
		for (let i = 0; i < 2; i++) await sync();
		expect(readdirSync(claude)).toEqual([]);
	});
});

it('gives up on a dead lock it may not move, and says why', async () => {
	const { server, sync, claude } = setup();
	server.save('triage');
	const work = join(claude, WORK);
	put(join(work, 'lock'), 'dead');
	utimesSync(join(work, 'lock'), long(), long());
	chmodSync(work, 0o555);
	let tries = 0;
	disk.before = (what, path) => {
		// Without a wait between tries nothing else runs, not even this test's own time limit.
		if (what === 'renameSync' && path.endsWith('/lock') && ++tries > 200) chmodSync(work, 0o755);
	};
	const report = await sync();
	if (existsSync(work)) chmodSync(work, 0o755);
	expect(tries).toBeLessThan(20);
	expect(report.items).toMatchObject([{ state: 'failed', why: expect.stringContaining("can't be written to") }]);
});

it('leaves the marker alone when a sync updated the folder while a push waited for the lock', async () => {
	const other = setup();
	for (const body of ['v1\n', 'mine\n', 'v3\n']) other.server.save('triage', body);
	await other.sync();

	const s = setup();
	s.server.save('triage', 'v1\n');
	await s.sync();
	put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
	const lock = join(s.claude, WORK, 'lock');
	let tries = 0;
	const others = (what: string, path: string) => {
		if (what !== 'writeFileSync' || path !== lock) return;
		disk.before = null;
		// The other session has the lock at the first try, and is done by the second.
		if (++tries === 1) {
			writeFileSync(lock, 'another');
			disk.before = others;
			return;
		}
		rmSync(join(s.claude, 'triage'), { recursive: true });
		cpSync(join(other.claude, 'triage'), join(s.claude, 'triage'), { recursive: true });
		rmSync(lock);
	};
	disk.before = others;
	const out = await pushSkill({ ...s.options, what: 'triage', cwd: s.claude, off: true, lockWaitMs: 5000 });
	expect(out).toMatchObject({ ok: true, text: expect.stringContaining('version 2') });
	expect(tries).toBe(2);
	expect(tree(join(s.claude, 'triage'))).toEqual(tree(join(other.claude, 'triage')));

	s.server.save('triage', 'v3\n');
	expect((await s.sync()).items.map((i) => i.state)).toEqual(['same']);
	s.server.save('triage', 'v4\n');
	expect((await s.sync()).items.map((i) => i.state)).toEqual(['updated']);
});

it('never leaves a half-written marker after a push', async () => {
	const s = setup();
	s.server.save('triage', 'v1\n');
	await s.sync();
	put(join(s.claude, 'triage/SKILL.md'), skillMd('triage', 'mine\n'));
	setSkillsOff(s.env, true);
	const touched: string[] = [];
	disk.before = (what, path) => {
		if ((what === 'openSync' || what === 'writeFileSync') && path.endsWith(join('triage', MARKER))) touched.push(path);
	};
	await pushSkill({ ...s.options, what: 'triage', cwd: s.home });
	expect(touched).toEqual([]);
	expect(JSON.parse(text(s.claude, 'triage', MARKER)).version).toBe(2);
	expect(readdirSync(s.claude)).toEqual(['triage']);
});

describe('a big library', () => {
	const fill = (server: FakeDashboard, count: number) => {
		for (let i = 0; i < count; i++) server.save(`skill-${i}`);
	};
	it('stops writing when its time is up, and the next sync carries on', async () => {
		const { server, sync, claude, agents } = setup(['claude', 'codex']);
		fill(server, 40);
		// A clock that only moves when a skill is written, so a busy machine changes nothing.
		const started = Date.now();
		let now = started;
		const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
		disk.before = (what, path) => {
			if (what === 'openSync' && path.endsWith(MARKER)) now += 1000;
		};
		const report = await sync({ deadline: started + 20_000 }).finally(() => clock.mockRestore());

		expect(now - started).toBeLessThan(22_000);
		expect(report).toMatchObject({ ok: false, again: true, changed: true, problem: expect.stringContaining('time') });
		const written = report.items.filter((i) => i.state === 'new').length;
		expect(written).toBeGreaterThan(0);
		expect(report.items.filter((i) => i.state === 'busy')).toHaveLength(80 - written);

		disk.before = null;
		expect(await sync()).toMatchObject({ ok: true, again: false });
		for (const dir of [claude, agents]) expect(readdirSync(dir)).toHaveLength(40);
	});

	it('lets its host work between skills, while writing and while only checking', async () => {
		const { server, sync, claude } = setup();
		fill(server, 12);
		let turn = 0;
		let ticking = true;
		const tick = () => void (turn++, ticking && setImmediate(tick));
		tick();
		const seen = new Map<string, number>();
		const watch = (step: string, file: (path: string) => boolean) => {
			seen.clear();
			disk.before = (what, path) => {
				if (what === step && file(path)) seen.set(path, turn);
			};
		};

		watch('openSync', (path) => path.endsWith(MARKER));
		await sync();
		expect(seen.size).toBe(12);
		expect(new Set(seen.values()).size).toBe(12);

		watch('readdirSync', (path) => path.startsWith(join(claude, 'skill-')));
		await sync();
		ticking = false;
		expect(seen.size).toBe(12);
		expect(new Set(seen.values()).size).toBe(12);
	});

	it('stops between skills when its host stops', async () => {
		const { server, sync, claude } = setup();
		fill(server, 10);
		const host = new AbortController();
		let written = 0;
		disk.before = (what, path) => {
			if (what === 'openSync' && path.endsWith(MARKER) && ++written === 3) host.abort();
		};
		await sync({ signal: host.signal });
		expect(readdirSync(claude)).toHaveLength(3);
		expect(readFileSync(join(claude, 'skill-0/SKILL.md'), 'utf8')).toBe(text(claude, 'skill-0/SKILL.md'));
		mkdirSync(join(claude, WORK));
	});
});
