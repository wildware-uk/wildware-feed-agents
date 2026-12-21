/** Test helpers for shared skills: a throwaway home, and a dashboard that holds skills in memory. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { digestOf, type SkillFile } from './skill-rules';

export const URL_ = 'https://dashboard.example.com';

export const skillMd = (name: string, body = 'Do the thing.\n', extra = '') =>
	`---\nname: ${name}\ndescription: Use when testing ${name}.\n${extra}---\n${body}`;

/** A home folder with the config folders of the tools named. */
export function fakeHome(tools: ('claude' | 'codex')[] = ['claude', 'codex']) {
	const home = mkdtempSync(join(tmpdir(), 'feed-skills-'));
	for (const tool of tools) mkdirSync(join(home, `.${tool}`));
	const claude = join(home, '.claude/skills');
	const agents = join(home, '.agents/skills');
	return { home, claude, agents, env: { HOME: home } as NodeJS.ProcessEnv };
}

export function put(path: string, content: string, mode = 0o644): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	chmodSync(path, mode);
}

export const text = (...parts: string[]) => readFileSync(join(...parts), 'utf8');
export const mode = (...parts: string[]) => statSync(join(...parts)).mode & 0o777;

/** Every file and folder under [dir], for "nothing changed" checks. */
export function tree(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.map((e) => {
			const path = join(e.parentPath, e.name);
			return `${path.slice(dir.length + 1)}${e.isFile() ? `=${readFileSync(path, 'utf8')}` : ''}`;
		})
		.sort();
}

type Stored = { version: number; description: string; files: SkillFile[] };
type Call = { method: string; path: string; body: Record<string, unknown> | null; headers: Record<string, string> };

/** The agent routes of a dashboard. `answer` replaces them, for a server that is broken or old. */
export class FakeDashboard {
	skills = new Map<string, Stored>();
	/** Skills switched off: not listed and not served, but a save from the right version still lands. */
	off = new Set<string>();
	calls: Call[] = [];
	team = 'team-1';
	answer: ((call: Call) => Response | Promise<Response> | null) | null = null;

	save(name: string, body = 'Do the thing.\n', files: SkillFile[] = [], md = skillMd(name, body)): Stored {
		const stored = {
			version: (this.skills.get(name)?.version ?? 0) + 1,
			description: `Use when testing ${name}.`,
			files: [{ path: 'SKILL.md', content: md, executable: false }, ...files]
		};
		this.skills.set(name, stored);
		return stored;
	}

	asked(method = 'GET', path?: string): number {
		return this.calls.filter((c) => c.method === method && (path === undefined || c.path === path)).length;
	}

	fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
		const call: Call = {
			method: init.method ?? 'GET',
			path: new URL(String(input)).pathname,
			body: init.body ? JSON.parse(String(init.body)) : null,
			headers: Object.fromEntries(new Headers(init.headers))
		};
		this.calls.push(call);
		init.signal?.throwIfAborted();
		return (await this.answer?.(call)) ?? this.handle(call);
	}) as typeof globalThis.fetch;

	private handle(call: Call): Response {
		const one = (name: string, s: Stored) => ({ name, description: s.description, version: s.version, digest: digestOf(s.files) });
		if (call.path === '/api/agent/skills') {
			const body = JSON.stringify({ team: this.team, skills: [...this.skills].filter(([name]) => !this.off.has(name)).map(([name, s]) => one(name, s)) });
			const etag = `"${digestOf([{ path: 'list', content: body, executable: false }])}"`;
			if (call.headers['if-none-match'] === etag) return new Response(null, { status: 304, headers: { etag } });
			return new Response(body, { headers: { etag } });
		}
		const name = call.path.split('/').pop()!;
		const now = this.skills.get(name);
		if (call.method === 'PUT') {
			if ((call.body!.baseVersion ?? 0) !== (now?.version ?? 0)) return Response.json({ error: 'conflict', message: 'it moved on' }, { status: 409 });
			const files = call.body!.files as SkillFile[];
			const saved = { version: (now?.version ?? 0) + 1, description: `Use when testing ${name}.`, files };
			this.skills.set(name, saved);
			return Response.json(one(name, saved), { status: now ? 200 : 201 });
		}
		return now && !this.off.has(name) ? Response.json({ ...one(name, now), files: now.files }) : Response.json({ error: 'not_found', message: 'no such skill' }, { status: 404 });
	}
}
