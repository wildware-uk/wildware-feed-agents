import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MARKER, syncSkills, WORK, type SyncOptions } from './skills';
import { fakeHome, FakeDashboard, text, tree, URL_ } from './skills-fake';

/**
 * A sync that is slow, or stopped dead part way (a laptop asleep) while another session takes
 * over. [disk.before] runs ahead of each step the engine takes on disk.
 */
const disk = vi.hoisted(() => ({ before: null as null | ((step: string, path: string) => void) }));
vi.mock('node:fs', async (original) => {
	const real = await original<typeof import('node:fs')>();
	const watched = Object.fromEntries(
		(['mkdirSync', 'openSync', 'renameSync', 'rmSync', 'readdirSync'] as const).map((step) => [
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
const spin = (ms: number) => {
	for (const end = performance.now() + ms; performance.now() < end; );
};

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

describe('a big library', () => {
	const fill = (server: FakeDashboard, count: number) => {
		for (let i = 0; i < count; i++) server.save(`skill-${i}`);
	};
	const slowly = (ms: number) => {
		disk.before = (what, path) => {
			if (what === 'openSync' && path.endsWith(MARKER)) spin(ms);
		};
	};

	it('stops writing when its time is up, and the next sync carries on', async () => {
		const { server, sync, claude, agents } = setup(['claude', 'codex']);
		fill(server, 40);
		slowly(15);
		const started = Date.now();
		const report = await sync({ deadline: started + 250 });

		expect(Date.now() - started).toBeLessThan(600);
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
