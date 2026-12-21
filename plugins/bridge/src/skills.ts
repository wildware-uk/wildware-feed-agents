/**
 * Shared skills: the team's skills, kept as ordinary skill folders on this machine.
 *
 * Claude Code and Codex already know how to find, list and load a skill folder, so nothing
 * here teaches them anything. It copies the dashboard's skills to where each tool looks, and
 * keeps the copies current.
 *
 * Those folders belong to the person. So the rules are lopsided on purpose:
 *
 * - We only ever change a folder that carries our marker, for this same skill and team, and
 *   still holds exactly what we wrote. Anything else is left alone and reported.
 * - Only a good answer from the dashboard removes anything. No answer, an odd answer or a
 *   refused token changes nothing.
 * - What arrives is checked again before it is written ([skillProblem]).
 * - A failure is a line in `skills status`, never an exception in whatever is hosting us, and
 *   nothing here prints: the hosts' output lands in a model's context.
 */
import { randomBytes } from 'node:crypto';
import {
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { digestOf, isLitter, MAX_BYTES, MAX_FILES, MAX_SKILLS, nameProblem, plainValue, readFrontmatter, SKILL_MD, skillProblem, type SkillFile } from './skill-rules';

/** In every folder we write: where it came from, and what it held when we wrote it. */
export const MARKER = '.wildware-feed.json';

/**
 * Our work folder inside a skills folder: the lock, skills being written, and folders being
 * replaced. It has to be on the same disk as the skills for a rename to be all-or-nothing.
 * Neither tool lists what is inside it: Codex skips folders starting with a dot, and Claude
 * Code only looks one level down.
 */
export const WORK = '.wildware-feed';

const STALE_LOCK_MS = 60_000;
/** How far ahead of the clock a lock's date may be before it is plainly wrong. */
const CLOCK_SLIP_MS = 5_000;
const REQUEST_MS = 15_000;
const SYNC_MS = 60_000;
const AT_ONCE = 6;
/** The part of a sync's time that may go on fetching, so that what was fetched is also written. */
const FETCH_SHARE = 0.6;
/** How long to leave a dashboard that said to slow down, when it didn't say for how long. */
const PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 10 * 60_000;

/** [name] is the skill it was written as, and [dashboard] only says where it was fetched. */
type Marker = { name?: string; dashboard: string; team: string; version: number; digest: string; executable?: string[] };
type Listed = { name: string; version: number; digest: string };
type Library = { team: string; skills: Listed[] };
type Skill = Listed & { files: SkillFile[] };
type Origin = { dashboard: string; team: string };

export type SkillState =
	| 'same'
	| 'new'
	| 'updated'
	| 'removed'
	/** Left alone: the person's own skill, a link, changed since we wrote it, somebody else's sync, or unreadable marker. */
	| 'own'
	| 'link'
	| 'edited'
	| 'other'
	| 'marker'
	/** Not written: it broke a rule, something went wrong, or another session was at it. */
	| 'refused'
	| 'failed'
	| 'busy';

export type SkillItem = { tool: string; name: string; state: SkillState; version?: number; why?: string };

export type SyncReport = {
	/** The dashboard's list was read, and there was time to act on all of it. */
	ok: boolean;
	/** A skill folder was written or removed. */
	changed: boolean;
	/** Something is still to do, and nothing is wrong: worth another go soon. */
	again: boolean;
	/** The dashboard said to slow down: how long to wait before that. */
	retryMs?: number;
	/** A skill folder is not as it was when this began, whoever changed it. */
	moved?: boolean;
	/** No Claude Code and no Codex on this machine. */
	nowhere?: boolean;
	problem?: string;
	items: SkillItem[];
};

export type SyncOptions = {
	baseUrl: string;
	token: string;
	env?: NodeJS.ProcessEnv;
	fetch?: typeof globalThis.fetch;
	signal?: AbortSignal;
	/** When to stop, as a clock time. The skills written by then are kept, and the rest wait. */
	deadline?: number;
	lockWaitMs?: number;
	/** Say what a sync would do, and write nothing. */
	dryRun?: boolean;
	/** The last list and its tag, so asking again costs a 304. */
	cache?: { etag?: string; library?: Library };
};

const quietly = <T>(read: () => T): T | null => {
	try {
		return read();
	} catch {
		return null;
	}
};
const linkOrFile = (path: string) => quietly(() => lstatSync(path));

// ── Where skills go ───────────────────────────────────────────────────────────

export type SkillFolder = {
	tool: string;
	/** The folder as the tool names it. */
	dir: string;
	/**
	 * Where that really is, or null when it is a link to nothing.
	 *
	 * Plenty of people keep `~/.claude/skills` in a dotfiles repo and link to it. That link is
	 * their choice of where skills live, and both tools follow it, so we do too, for the
	 * folder itself. Links *inside* it are never followed. Resolving it here also shows when
	 * both tools share one folder, which must be synced once.
	 */
	real: string | null;
	/** Codex's older skills folder. It still reads it, so a skill there would be listed twice. */
	legacy?: string;
};

function realPlace(path: string): string | null {
	const real = quietly(() => realpathSync(path));
	if (real) return real;
	if (linkOrFile(path)) return null;
	const parent = dirname(path);
	if (parent === path) return path;
	const above = realPlace(parent);
	return above && join(above, basename(path));
}

/** The skills folder of each tool on this machine, which means: its config folder exists. */
export function skillFolders(env: NodeJS.ProcessEnv = process.env): SkillFolder[] {
	const home = env.HOME || env.USERPROFILE;
	const isFolder = (path: string) => quietly(() => statSync(path).isDirectory()) === true;
	const claude = env.CLAUDE_CONFIG_DIR || (home && join(home, '.claude'));
	const codex = env.CODEX_HOME || (home && join(home, '.codex'));

	const found: SkillFolder[] = [];
	if (claude && isFolder(claude)) {
		const dir = resolve(claude, 'skills');
		found.push({ tool: 'Claude Code', dir, real: realPlace(dir) });
	}
	if (codex && home && isFolder(codex)) {
		const dir = resolve(home, '.agents/skills');
		const real = realPlace(dir);
		if (found[0]?.real && found[0].real === real) found[0].tool = 'Claude Code and Codex';
		else found.push({ tool: 'Codex', dir, real, legacy: resolve(codex, 'skills') });
	}
	return found;
}

// ── On or off ─────────────────────────────────────────────────────────────────

/** One switch for the machine, since one skills folder serves every session on it. */
function switchPath(env: NodeJS.ProcessEnv): string | null {
	const home = env.HOME || env.USERPROFILE;
	const config = env.XDG_CONFIG_HOME || (home && join(home, '.config'));
	return config ? join(config, 'wildware-feed', 'skills-off') : null;
}

/** Off by the plugin's option, by `AGENT_DASHBOARD_SKILLS=off`, or by `skills off`. Any one is enough. */
export function skillsOff(env: NodeJS.ProcessEnv = process.env): boolean {
	const saved = switchPath(env);
	return (
		[env.CLAUDE_PLUGIN_OPTION_SKILLS, env.AGENT_DASHBOARD_SKILLS].some((value) => value?.trim().toLowerCase() === 'off') ||
		(saved !== null && existsSync(saved))
	);
}

export function setSkillsOff(env: NodeJS.ProcessEnv, off: boolean): void {
	const path = switchPath(env);
	if (!path) throw new Error('there is no home folder to keep the switch in');
	if (!off) return rmSync(path, { force: true });
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, 'Shared skills are not synced on this machine. Undo with: feed.mjs skills on\n');
}

// ── Asking the dashboard ──────────────────────────────────────────────────────

/** Something to tell the person, in words that finish "Shared skills not synced: …". */
class Problem extends Error {}

/** The dashboard said to slow down (429). */
class Pause extends Problem {
	constructor(readonly ms: number) {
		super(`the dashboard asked for a pause, so try again in ${inWords(ms)}`);
	}
}

const inWords = (ms: number) => (ms > 90_000 ? `${Math.ceil(ms / 60_000)} minutes` : ms >= 60_000 ? 'a minute' : `${Math.ceil(ms / 1000)} seconds`);

/** Retry-After is a number of seconds or a date. Neither may stop syncing for hours, or make it hammer. */
function pauseAsked(header: string | null): number {
	const value = header?.trim() ?? '';
	const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
	return Number.isNaN(ms) ? PAUSE_MS : Math.min(Math.max(ms, 1000), LONGEST_PAUSE_MS);
}

const place = (baseUrl: string) => baseUrl.replace(/\/+$/, '');

async function ask(options: SyncOptions, path: string, init: RequestInit = {}): Promise<Response> {
	const left = Math.min(REQUEST_MS, (options.deadline ?? Infinity) - Date.now());
	if (left <= 0) throw new Problem('it ran out of time');
	const limit = AbortSignal.timeout(left);
	try {
		return await (options.fetch ?? fetch)(`${place(options.baseUrl)}/api/agent/skills${path}`, {
			...init,
			headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${options.token}` },
			// A redirect would carry the token to wherever it pointed.
			redirect: 'error',
			signal: options.signal ? AbortSignal.any([options.signal, limit]) : limit
		});
	} catch {
		throw new Problem(limit.aborted ? 'the dashboard took too long to answer' : "the dashboard can't be reached");
	}
}

/** What a refusal means. Only for the list: a 404 for one skill just means it is gone. */
function refusal({ status, headers }: Response): Problem {
	if (status === 404) return new Problem('this dashboard has no shared skills yet (it may need an update)');
	if (status === 401 || status === 403) return new Problem('the dashboard refused this token');
	if (status === 429) return new Pause(pauseAsked(headers.get('retry-after')));
	return new Problem(`the dashboard answered ${status}`);
}

const isListed = (s: unknown): s is Listed => {
	const skill = s as Listed | null;
	return typeof skill?.name === 'string' && Number.isInteger(skill.version) && typeof skill.digest === 'string';
};

/** The library as it is now. Throws unless the answer is one we could safely remove folders by. */
async function readLibrary(options: SyncOptions): Promise<Library> {
	const cache = options.cache ?? {};
	const response = await ask(options, '', { headers: cache.etag ? { 'if-none-match': cache.etag } : {} });
	if (response.status === 304 && cache.library) return cache.library;
	if (response.status !== 200) throw refusal(response);
	const body = (await response.json().catch(() => null)) as { team?: unknown; skills?: unknown } | null;
	if (typeof body?.team !== 'string' || !body.team || !Array.isArray(body.skills) || !body.skills.every(isListed)) {
		throw new Problem("the dashboard's answer made no sense");
	}
	cache.library = { team: body.team, skills: body.skills };
	cache.etag = response.headers.get('etag') ?? undefined;
	return cache.library;
}

type Fetched = Skill | { state: 'refused' | 'failed'; why: string };

/** One skill, checked. Throws only a [Pause], which is about all of them. */
async function readSkill(options: SyncOptions, name: string): Promise<Fetched> {
	const failed = (why: string): Fetched => ({ state: 'failed', why });
	const refused = (why: string): Fetched => ({ state: 'refused', why });
	try {
		const response = await ask(options, `/${encodeURIComponent(name)}`);
		if (response.status === 404) return failed('it was gone by the time it was fetched');
		if (response.status !== 200) throw refusal(response);
		const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
		if (!isListed(body) || body.name !== name || !Array.isArray(body.files)) return failed("the dashboard's answer made no sense");
		const { version, digest, description, files: sent } = body as Listed & { description: unknown; files: Partial<SkillFile>[] };
		const files = sent.map((f) => ({ path: f?.path, content: f?.content, executable: f?.executable === true }) as SkillFile);
		const problem = skillProblem(name, description, files);
		if (problem) return refused(problem);
		if (digestOf(files) !== digest) return refused("its files don't match the fingerprint sent with them");
		return { name, version, digest, files };
	} catch (error) {
		if (error instanceof Pause) throw error;
		return failed(error instanceof Problem ? error.message : 'it could not be read');
	}
}

// ── What is here already ──────────────────────────────────────────────────────

/**
 * A skill folder's files, or the reason it can't be one. [ignore] names what to pass over.
 *
 * A link, a stray dotfile or a picture is a reason, not something to skip: for a push it
 * must be said, and for a sync it means the person has put something of theirs in there.
 */
function readFolder(dir: string, ignore: (name: string) => boolean, flags?: string[]): { files: SkillFile[] } | { problem: string } {
	const files: SkillFile[] = [];
	const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const walk = (prefix: string): string | null => {
		for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
			const path = prefix + entry.name;
			if (isLitter(entry.name) || (!prefix && (entry.name === MARKER || ignore(entry.name)))) continue;
			if (entry.name.startsWith('.')) return `${path} starts with a dot, and a shared skill can't hold hidden files`;
			if (entry.isDirectory()) {
				const problem = walk(`${path}/`);
				if (problem) return problem;
				continue;
			}
			if (!entry.isFile()) return `${path} is a link, and a shared skill can only hold plain files`;
			if (files.length >= MAX_FILES) return `it has more than ${MAX_FILES} files`;
			const info = statSync(join(dir, path));
			if (info.size > MAX_BYTES) return `${path} is over 512 KB`;
			const content = quietly(() => utf8.decode(readFileSync(join(dir, path))));
			if (content === null) return `${path} is not plain text`;
			files.push({ path, content, executable: flags ? flags.includes(path) : (info.mode & 0o111) !== 0 });
		}
		return null;
	};
	const problem = quietly(() => ({ problem: walk('') })) ?? { problem: "it can't be read" };
	if (problem.problem) return { problem: problem.problem };
	return { files: files.sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

/** The marker's text, or null when there is none we would trust. A linked marker is not one. */
const markerText = (folder: string) => (linkOrFile(join(folder, MARKER))?.isFile() ? quietly(() => readFileSync(join(folder, MARKER), 'utf8')) : null);

function readMarker(folder: string): Marker | null {
	const m = quietly(() => JSON.parse(markerText(folder) ?? '') as Marker | null);
	const good =
		typeof m?.dashboard === 'string' &&
		typeof m.team === 'string' &&
		Number.isInteger(m.version) &&
		typeof m.digest === 'string' &&
		(m.executable === undefined || Array.isArray(m.executable));
	return good ? m : null;
}

type Local = { kind: 'absent' | 'own' | 'link' | 'marker' | 'other' | 'edited' | 'clean'; marker?: Marker; digest?: string };

/**
 * Whose the entry at [folder] is. Only `clean` may be replaced or removed.
 *
 * A marker for another name came along when the person copied one of ours to start their own.
 * The team alone says whose library it is: one dashboard can have several addresses.
 */
function look(folder: string, team: string | null): Local {
	const entry = linkOrFile(folder);
	if (!entry) return { kind: 'absent' };
	if (entry.isSymbolicLink()) return { kind: 'link' };
	if (!entry.isDirectory() || !linkOrFile(join(folder, MARKER))) return { kind: 'own' };
	const marker = readMarker(folder);
	if (!marker) return { kind: 'marker' };
	if (marker.name !== basename(folder)) return { kind: 'own' };
	if (team !== null && marker.team !== team) return { kind: 'other', marker };
	const read = readFolder(folder, () => false, marker.executable);
	const digest = 'files' in read ? digestOf(read.files) : undefined;
	return { kind: digest === marker.digest ? 'clean' : 'edited', marker, digest };
}

// ── Deciding ──────────────────────────────────────────────────────────────────

type Plan = { name: string; state: SkillState; act?: 'write' | 'mark' | 'remove'; version?: number; why?: string };

/** What a shared skill needs in one folder. Reads only, so it can run again once we hold the lock. */
function planShared(folder: SkillFolder, real: string, team: string, { name, version, digest }: Listed): Plan {
	const at = join(real, name);
	const local = look(at, team);
	if (inLegacy(folder, at, name)) {
		return { name, version, state: local.kind === 'edited' ? 'edited' : 'own', act: local.kind === 'clean' ? 'remove' : undefined };
	}
	if (local.kind === 'absent') return { name, version, state: 'new', act: 'write' };
	if ((local.kind === 'clean' || local.kind === 'edited') && local.digest === digest) {
		// The same text, maybe because an edit made here was saved: just note the version.
		const noted = local.marker!.version === version && local.kind === 'clean';
		return { name, version, state: 'same', act: noted ? undefined : 'mark' };
	}
	if (local.kind === 'clean') return { name, version, state: 'updated', act: 'write' };
	return { name, version, state: local.kind };
}

/** What a folder that is not a shared skill needs, or null when it has nothing to do with us. */
function planUnshared(real: string, team: string, name: string): Plan | null {
	const { kind } = look(join(real, name), team);
	if (kind === 'clean') return { name, state: 'removed', act: 'remove' };
	return kind === 'edited' ? { name, state: 'edited', why: 'it is no longer shared' } : null;
}

/** Whether the person has their own skill of this name where Codex would list it beside ours. */
function inLegacy(folder: SkillFolder, ours: string, name: string): boolean {
	if (!folder.legacy) return false;
	const theirs = quietly(() => realpathSync(join(folder.legacy!, name)));
	return theirs !== null && theirs !== ours && existsSync(join(theirs, SKILL_MD));
}

// ── Writing ───────────────────────────────────────────────────────────────────

type Lock = {
	/** Whether it is still ours. Someone may have taken it, having decided we were dead. */
	held: () => boolean;
	/** Right before a change: throws if it is no longer ours, and otherwise shows we are alive. */
	check: () => void;
	release: () => void;
};

/**
 * One writer per skills folder, across every session on the machine.
 *
 * The lock is a file only one process can create. A holder touches it before each change, so
 * one that has sat still for a minute was left by a crash and may be taken over. Taking over
 * leaves the old holder, or a session that took over at the same moment, with a lock that is no
 * longer its own: it sees that before its next change and stops.
 *
 * It can also be frozen between looking and changing, for as long as a laptop sleeps. So every
 * change is a rename out of or into a work folder that is made once, and that whoever takes
 * over deletes ([recover]): waking up, the rename finds nothing there and fails.
 */
async function takeLock(real: string, until: number): Promise<Lock | null> {
	const work = join(real, WORK);
	const path = join(work, 'lock');
	const id = randomBytes(8).toString('hex');
	for (;;) {
		let stuck: unknown;
		mkdirSync(real, { recursive: true, mode: 0o755 });
		if (!linkOrFile(work)) quietly(() => mkdirSync(work, { mode: 0o755 }));
		const at = linkOrFile(work);
		// Not there at all means we may not write here, or its last user just cleared it away.
		if (!at) mkdirSync(work, { mode: 0o755 });
		else if (!at.isDirectory()) throw new Problem(`${work} is not a folder, so there is nowhere safe to work`);
		try {
			writeFileSync(path, id, { flag: 'wx' });
			const held = () => quietly(() => readFileSync(path, 'utf8')) === id;
			const check = () => {
				if (!held()) throw new Error('another session took the lock');
				utimesSync(path, new Date(), new Date());
			};
			const release = () => {
				if (held()) quietly(() => rmSync(path));
				quietly(() => rmdirSync(work));
			};
			return { held, check, release };
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== 'EEXIST' && code !== 'ENOENT') throw error;
		}
		// A date in the future is from a clock that was wrong. Waiting for it to pass could take years.
		const age = Date.now() - (linkOrFile(path)?.mtimeMs ?? Date.now());
		if (age > STALE_LOCK_MS || age < -CLOCK_SLIP_MS) {
			const aside = `${path}-${id}`;
			try {
				renameSync(path, aside);
				quietly(() => rmSync(aside));
				continue;
			} catch (error) {
				// Gone already means somebody else moved it. Otherwise we may not touch what is in here.
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') stuck = error;
			}
		}
		if (Date.now() >= until) {
			if (stuck) throw stuck;
			return null;
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

/**
 * Deletes an old copy of ours, out of the way first under a name that [recover] always deletes.
 * Killed part way, what is left can then never be put back as if it were a skill.
 */
function discard(real: string, old: string): void {
	const gone = join(real, WORK, `new-${randomBytes(6).toString('hex')}`);
	renameSync(old, gone);
	rmSync(gone, { recursive: true, force: true });
}

/**
 * Tidies what a crash left: half-written skills go, and a folder that was set aside comes back.
 * Says whether one did, since it may need something done that nobody has planned.
 */
function recover(real: string, check: () => void): boolean {
	const work = join(real, WORK);
	let back = false;
	check();
	for (const run of readdirSync(work)) {
		const at = join(work, run);
		if (run.startsWith('new-') || run.startsWith('lock-')) rmSync(at, { recursive: true, force: true });
		if (!run.startsWith('old-') || !linkOrFile(at)?.isDirectory()) continue;
		for (const name of readdirSync(at)) {
			const kept = join(at, name);
			check();
			if (!nameProblem(name) && !linkOrFile(join(real, name))) {
				renameSync(kept, join(real, name));
				back = true;
			} else if (look(kept, null).kind === 'clean') discard(real, kept);
		}
		quietly(() => rmdirSync(at));
	}
	return back;
}

function writePlain(path: string, content: string, mode: number): void {
	const file = openSync(path, 'wx', mode);
	try {
		writeFileSync(file, content, 'utf8');
		// Renaming a folder can reach the disk before its files do. After a power cut that would
		// leave empty files, which look like somebody's edit and would be left alone for good.
		fsyncSync(file);
	} finally {
		closeSync(file);
	}
	chmodSync(path, mode);
}

const markerFor = (from: Origin, skill: Listed, executable?: string[]) =>
	`${JSON.stringify(
		{
			about: 'A shared skill, kept current by Wildware Feed. If you change it, it is left alone until you push it.',
			name: skill.name,
			...from,
			version: skill.version,
			digest: skill.digest,
			executable
		},
		null,
		2
	)}\n`;

/**
 * Writes a whole skill into [folder], which nobody can see yet.
 *
 * Folders are made one at a time and only once. If one of ours has gone, somebody took over and
 * cleared it away, and making it again would carry on with half a skill.
 */
function writeSkill(folder: string, skill: Skill, from: Origin): void {
	const made = new Set<string>();
	const makeFolder = (path: string) => {
		if (made.has(path)) return;
		if (path !== folder) makeFolder(dirname(path));
		mkdirSync(path);
		chmodSync(path, 0o755);
		made.add(path);
	};
	makeFolder(folder);
	let honest = true;
	for (const file of skill.files) {
		const path = join(folder, ...file.path.split('/'));
		makeFolder(dirname(path));
		writePlain(path, file.content, file.executable ? 0o755 : 0o644);
		honest &&= (statSync(path).mode & 0o111) !== 0 === file.executable;
	}
	// Windows and some shared disks don't keep the run bit. There, remember it ourselves.
	const flags = honest ? undefined : skill.files.filter((f) => f.executable).map((f) => f.path);
	writePlain(join(folder, MARKER), markerFor(from, skill, flags), 0o644);
}

/** Puts a new marker in a skill folder, whole or not at all. [fresh] is where to write it first. */
function putMarker(target: string, fresh: string, content: string, lock: Lock): void {
	writePlain(fresh, content, 0o644);
	lock.check();
	renameSync(fresh, join(target, MARKER));
}

/**
 * Does one plan. Each step leaves either the old folder or the new one in place, whole. The lock
 * is checked right before each rename that touches the person's folder.
 */
function carryOut(plan: Plan, real: string, run: string, from: Origin, skill: Skill | Listed, lock: Lock): SkillState {
	const target = join(real, plan.name);
	const fresh = join(real, WORK, `new-${run}`, plan.name);
	const aside = join(real, WORK, `old-${run}`, plan.name);
	if (plan.act === 'mark') {
		putMarker(target, fresh, markerFor(from, skill, readMarker(target)?.executable), lock);
		return plan.state;
	}
	if (plan.act === 'write') {
		writeSkill(fresh, skill as Skill, from);
		if (look(fresh, from.team).kind !== 'clean') throw new Problem('it did not read back the way it was written');
	}
	if (linkOrFile(target)) {
		lock.check();
		renameSync(target, aside);
		// Someone may have saved a change in the moment since we looked.
		if (look(aside, from.team).kind !== 'clean') {
			renameSync(aside, target);
			return 'edited';
		}
	}
	if (plan.act === 'write') {
		try {
			lock.check();
			renameSync(fresh, target);
		} catch (error) {
			if (linkOrFile(aside) && !linkOrFile(target)) renameSync(aside, target);
			throw error;
		}
	}
	if (linkOrFile(aside)) discard(real, aside);
	return plan.state;
}

function whyFailed(error: unknown): string {
	if (error instanceof Problem) return error.message;
	const code = (error as NodeJS.ErrnoException)?.code;
	if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return "that folder can't be written to";
	if (code === 'ENOSPC' || code === 'EDQUOT') return 'the disk is full';
	return `it could not be written${code ? ` (${code})` : ''}`;
}

// ── A sync ────────────────────────────────────────────────────────────────────

/** Brings this machine's copies in line with the dashboard. Never throws. */
export async function syncSkills(options: SyncOptions): Promise<SyncReport> {
	try {
		return await sync({ ...options, deadline: options.deadline ?? Date.now() + SYNC_MS });
	} catch (error) {
		const retryMs = error instanceof Pause ? error.ms : undefined;
		return { ok: false, changed: false, again: retryMs !== undefined, retryMs, items: [], problem: whyFailed(error) };
	}
}

async function sync(options: SyncOptions & { deadline: number }): Promise<SyncReport> {
	const report: SyncReport = { ok: true, changed: false, again: false, items: [] };
	const folders = skillFolders(options.env);
	if (!folders.length) return { ...report, nowhere: true };

	// What was here before we asked. If a folder has changed by the time we act, another
	// session did it, perhaps from a newer list than ours, and ours must not undo it.
	const markers = (real: string) => new Map((quietly(() => readdirSync(real)) ?? []).map((name) => [name, markerText(join(real, name))]));
	const before = new Map(folders.map((f) => [f.dir, f.real ? markers(f.real) : new Map<string, string | null>()]));

	const library = await readLibrary(options);
	const from: Origin = { dashboard: place(options.baseUrl), team: library.team };
	const wanted = new Map<string, Listed>();
	const refused = new Map<string, string>();
	for (const skill of library.skills) {
		if (wanted.has(skill.name)) continue;
		wanted.set(skill.name, skill);
		const problem = nameProblem(skill.name) ?? (wanted.size > MAX_SKILLS ? `there are more than ${MAX_SKILLS} skills` : null);
		if (problem) refused.set(skill.name, problem);
	}

	/** Set once there was no time left for something, or the dashboard said to slow down. */
	let late = false;
	let pause: Pause | undefined;
	const over = () => Date.now() >= options.deadline || options.signal?.aborted === true;
	/** Reading and writing here block, so whatever is hosting us gets a turn between skills. */
	const breathe = () => new Promise<void>((next) => setImmediate(next));
	const waiting = ({ name, version }: { name: string; version?: number }): Plan => ({
		name,
		version,
		state: 'busy',
		why: pause ? 'still to come: the dashboard asked for a pause' : late ? 'still to come: time ran out' : undefined
	});

	const planOne = (folder: SkillFolder, real: string, name: string): Plan | null => {
		const skill = wanted.get(name);
		const why = refused.get(name);
		if (skill && why) return { name, version: skill.version, state: 'refused', why };
		const plan = skill ? planShared(folder, real, from.team, skill) : planUnshared(real, from.team, name);
		const moved = plan?.act && markerText(join(real, name)) !== (before.get(folder.dir)!.get(name) ?? null);
		return moved ? { ...plan!, state: 'busy', act: undefined } : plan;
	};
	const planAll = async (folder: SkillFolder): Promise<Plan[]> => {
		const { real } = folder;
		if (!real) return [...wanted.values()].map(({ name, version }) => ({ name, version, state: 'failed', why: `${folder.dir} is a link to nothing` }));
		const here = (quietly(() => readdirSync(real)) ?? []).filter((name) => !nameProblem(name));
		const plans: Plan[] = [];
		for (const name of [...new Set([...wanted.keys(), ...here])].sort()) {
			await breathe();
			late ||= over();
			const plan = !late ? planOne(folder, real, name) : wanted.has(name) ? waiting(wanted.get(name)!) : null;
			if (plan) plans.push(plan);
		}
		return plans;
	};

	const plans = new Map<SkillFolder, Plan[]>();
	for (const folder of folders) plans.set(folder, await planAll(folder));

	const needed = [...new Set([...plans.values()].flat().flatMap((p) => (p.act === 'write' ? [p.name] : [])))];
	const fetched = new Map<string, Fetched>();
	const fetchBy = Date.now() + Math.floor((options.deadline - Date.now()) * FETCH_SHARE);
	const fetchSome = async () => {
		while (needed.length && !pause && !late) {
			const name = needed.shift()!;
			try {
				const got = await readSkill({ ...options, deadline: fetchBy }, name);
				if (Date.now() >= fetchBy || options.signal?.aborted) late = true;
				if (!late || !('state' in got && got.state === 'failed')) fetched.set(name, got);
			} catch (error) {
				if (!(error instanceof Pause)) throw error;
				if (!pause || error.ms > pause.ms) pause = error;
			}
		}
	};
	await Promise.all(Array.from({ length: AT_ONCE }, fetchSome));

	/** A plan to write a skill we couldn't get, or didn't expect to need, comes to nothing. */
	const settle = (plan: Plan): Plan => {
		if (plan.act !== 'write') return plan;
		const skill = fetched.get(plan.name);
		if (!skill) return waiting(plan);
		if ('state' in skill) return { ...plan, ...skill, act: undefined };
		return { ...plan, version: skill.version };
	};

	for (const [folder, first] of plans) {
		let settled = first.map(settle);
		const leftovers = folder.real !== null && linkOrFile(join(folder.real, WORK)) !== null;
		if (!options.dryRun && folder.real && (leftovers || settled.some((p) => p.act))) {
			settled = await apply(folder.real, settled);
		}
		for (const { act: _, ...item } of settled) {
			report.items.push({ tool: folder.tool, ...item });
			report.changed ||= !options.dryRun && (item.state === 'new' || item.state === 'updated' || item.state === 'removed');
			report.again ||= item.state === 'busy';
		}

		async function apply(real: string, pending: Plan[]): Promise<Plan[]> {
			const give = (state: SkillState, why?: string) => pending.map((p) => (p.act ? { ...p, act: undefined, state, why } : p));
			let lock: Lock | null;
			try {
				lock = await takeLock(real, Math.min(options.deadline, Date.now() + (options.lockWaitMs ?? 5000)));
			} catch (error) {
				return give('failed', whyFailed(error));
			}
			if (!lock) return give('busy');
			const run = randomBytes(6).toString('hex');
			const mine = { fresh: join(real, WORK, `new-${run}`), aside: join(real, WORK, `old-${run}`) };
			try {
				if (recover(real, lock.check)) report.again = true;
				mkdirSync(mine.fresh);
				mkdirSync(mine.aside);
				const done: Plan[] = [];
				let lost = false;
				for (const pended of pending) {
					if (!pended.act) {
						done.push(pended);
						continue;
					}
					await breathe();
					if (lost || over()) {
						late ||= !lost;
						done.push(lost ? { ...pended, state: 'busy' } : waiting(pended));
						continue;
					}
					let plan = pended;
					try {
						lock.check();
						// Again, now that nobody else is writing: things may have moved while we waited.
						const now = planOne(folder, real, pended.name);
						if (!now) continue;
						plan = settle(now);
						if (plan.act) {
							const got = fetched.get(plan.name);
							const skill = plan.act === 'write' ? (got as Skill) : (wanted.get(plan.name) ?? { name: plan.name, version: 0, digest: '' });
							const state = carryOut(plan, real, run, from, skill, lock);
							// An own skill in Codex's older folder: ours was removed, and theirs is what's left.
							report.changed ||= plan.act === 'remove' && state === 'own';
							plan = { ...plan, state };
						}
						done.push(plan);
					} catch (error) {
						lost = !lock.held();
						done.push(lost ? { ...plan, state: 'busy' } : { ...plan, state: 'failed', why: whyFailed(error) });
					}
				}
				return done;
			} catch (error) {
				return lock.held() ? give('failed', whyFailed(error)) : give('busy');
			} finally {
				quietly(() => rmSync(mine.fresh, { recursive: true, force: true }));
				// A folder still in there is one we failed to put back: the next sync will.
				quietly(() => rmdirSync(mine.aside));
				lock.release();
			}
		}
	}

	report.moved = folders.some((folder) => {
		const was = before.get(folder.dir)!;
		const now = folder.real ? markers(folder.real) : was;
		return now.size !== was.size || [...now].some(([name, marker]) => was.get(name) !== marker);
	});
	late ||= over() && report.items.some((i) => i.state === 'failed' || i.state === 'busy');
	if (!late && !pause) return report;
	return { ...report, ok: false, again: true, retryMs: pause?.ms, problem: late ? 'it ran out of time' : undefined };
}

// ── For as long as a session lasts ────────────────────────────────────────────

/**
 * What a host passes to have skills synced while it runs. A host given none leaves the skills
 * folders alone, which is also what keeps a test from writing into somebody's real home.
 */
export type HostedSkills = {
	env?: NodeJS.ProcessEnv;
	/** Asked before every sync, since the switch can change while a session runs. */
	off?: () => boolean;
};

export type Keeper = {
	/** The dashboard said a skill changed. */
	changed: () => void;
	stop: () => void;
};

/**
 * Syncs now, soon after each change, and every ten minutes in case a change was missed.
 *
 * A burst of changes makes one sync. The wait is stretched by a random amount because every
 * session on the machine hears the same event, and the first to finish saves the others the work.
 * A dashboard that asked for a pause gets it, whatever changes meanwhile.
 */
export function keepSkillsSynced(options: SyncOptions & HostedSkills & { settleMs?: number; everyMs?: number; log?: (line: string) => void }): Keeper {
	const { settleMs = 2000, everyMs = 10 * 60_000, log = () => {}, off = () => skillsOff(options.env), ...rest } = options;
	const stopped = new AbortController();
	const cache = {};
	let timer: NodeJS.Timeout | undefined;
	let running = false;
	let wantedAgain = false;
	let said: string | undefined;
	let pausedUntil = 0;

	const soon = () => settleMs + Math.random() * settleMs + Math.max(0, pausedUntil - Date.now());
	const after = (ms: number) => {
		clearTimeout(timer);
		if (stopped.signal.aborted) return;
		timer = setTimeout(go, ms);
		// Never the reason a process stays alive.
		timer.unref();
	};
	const go = async () => {
		running = true;
		wantedAgain = false;
		if (!off()) {
			const report = await syncSkills({ ...rest, cache, signal: stopped.signal });
			if (report.problem && report.problem !== said && !stopped.signal.aborted) log(`shared skills not synced: ${report.problem}`);
			said = report.problem;
			wantedAgain ||= report.again;
			pausedUntil = Date.now() + (report.retryMs ?? 0);
		}
		running = false;
		after(wantedAgain ? soon() : everyMs);
	};
	void go();

	return {
		changed: () => {
			if (running) wantedAgain = true;
			else after(soon());
		},
		stop: () => {
			stopped.abort();
			clearTimeout(timer);
		}
	};
}

// ── Saying it ─────────────────────────────────────────────────────────────────

const LEFT_ALONE: SkillState[] = ['own', 'link', 'edited', 'other', 'marker'];

/** A sync in a line. */
export function describeSync(report: SyncReport): string {
	if (report.nowhere) return 'Neither Claude Code nor Codex is set up on this machine, so there is nowhere to put shared skills.';
	if (report.problem && !report.items.length) return `Shared skills not synced: ${report.problem}.`;
	const next = report.retryMs
		? ` The dashboard asked for a pause: run \`skills sync\` again in ${inWords(report.retryMs)}.`
		: report.problem
			? ' Time ran out: run `skills sync` again to carry on.'
			: '';
	const names = (...states: SkillState[]) => new Set(report.items.filter((i) => states.includes(i.state)).map((i) => i.name)).size;
	const all = new Set(report.items.map((i) => i.name)).size;
	if (!all) return 'The dashboard has no shared skills.';
	const parts = [
		[names('new'), 'new'],
		[names('updated'), 'updated'],
		[names('removed'), 'removed'],
		[names(...LEFT_ALONE), 'left alone'],
		[names('refused', 'failed'), 'skipped'],
		[names('busy'), next ? 'still to come' : 'being synced by another session']
	].filter(([count]) => count);
	if (!parts.length && !next) return `Shared skills: ${all}, all up to date.`;
	const more = names(...LEFT_ALONE, 'refused', 'failed') ? ' See `skills status`.' : '';
	return `Shared skills: ${parts.map(([count, what]) => `${count} ${what}`).join(', ')}.${more}${next}`;
}

function describeItem({ state, name, why }: SkillItem): string {
	switch (state) {
		case 'same':
			return 'up to date';
		case 'new':
			return 'not here yet, run `skills sync`';
		case 'updated':
			return 'has an older version, run `skills sync`';
		case 'removed':
			return 'no longer shared, `skills sync` will remove it';
		case 'own':
			return 'has your own skill of that name, which wins';
		case 'link':
			return 'has a link of that name, left alone';
		case 'edited':
			return why ? `edited here and ${why.replace(/^it is /, '')}, left alone` : `edited here, left alone. Send your changes with \`skills push ${name}\``;
		case 'other':
			return 'has one synced from another team, left alone';
		case 'marker':
			return `has a folder whose ${MARKER} can't be read, left alone`;
		case 'busy':
			return why ?? 'being synced by another session';
		default:
			return `skipped: ${why ?? 'something went wrong'}`;
	}
}

/** How each shared skill stands here, a line each. For a report from a dry run. */
export function describeStatus(report: SyncReport): string {
	if (report.nowhere || !report.items.length) return describeSync(report);
	const lines: string[] = [];
	for (const name of [...new Set(report.items.map((i) => i.name))].sort()) {
		const items = report.items.filter((i) => i.name === name);
		const version = items.find((i) => i.version)?.version;
		const said = new Map<string, string[]>();
		for (const item of items) said.set(describeItem(item), [...(said.get(describeItem(item)) ?? []), item.tool]);
		const shown = nameProblem(name) ? JSON.stringify(name.slice(0, 64)) : name;
		lines.push(`${shown}${version ? ` (version ${version})` : ''}: ${[...said].map(([what, tools]) => `${tools.join(' and ')} ${what}`).join('; ')}`);
	}
	return lines.join('\n');
}

// ── Sending one ───────────────────────────────────────────────────────────────

type Candidate = { path: string; files: SkillFile[]; digest: string; marker: Marker | null };

/**
 * Reads a folder to send. A git repo around it is the person's business and stays out of it. So
 * does the marker of the skill it was copied from: under another name, it is a new one.
 */
function readCandidate(path: string): Candidate {
	const marker = readMarker(path);
	const read = readFolder(path, (name) => name === '.git', marker?.executable);
	if ('problem' in read) throw new Problem(`${path} can't be shared: ${read.problem}`);
	return { path, files: read.files, digest: digestOf(read.files), marker: marker?.name === basename(path) ? marker : null };
}

/** The folder meant by a skill's name, or by a path. */
function findSkill(what: string, env: NodeJS.ProcessEnv, cwd: string): Candidate {
	const holds = (dir: string) => existsSync(join(dir, SKILL_MD));
	if (!nameProblem(what)) {
		// A link is followed here: they named it, and we only read. Two links to one folder are one.
		const here = skillFolders(env).flatMap((f) => (f.real ? [join(f.real, what), ...(f.legacy ? [join(f.legacy, what)] : [])] : []));
		const paths = [...new Set(here.filter(holds).map((path) => realpathSync(path)))];
		let found = paths.map(readCandidate);
		// The copy we synced for the other tool is not the one they mean.
		const theirs = found.filter((c) => c.digest !== c.marker?.digest);
		if (theirs.length) found = theirs.filter((c, i) => theirs.findIndex((d) => d.digest === c.digest) === i);
		else found = found.slice(0, 1);
		if (found.length > 1) throw new Problem(`There are ${found.length} different skills called ${what}. Say which folder:\n${found.map((c) => `  ${c.path}`).join('\n')}`);
		if (found.length) return found[0];
	}
	const path = resolve(cwd, what);
	if (holds(path)) return readCandidate(realpathSync(path));
	throw new Problem(
		what.includes('/') || what.includes(sep) ? `There is no ${SKILL_MD} in ${path}.` : `There is no skill called ${what} here. Give its name, or the path of its folder.`
	);
}

/** [off]: skills are switched off here in some way the environment doesn't show. */
type PushOptions = SyncOptions & { what: string; note?: string; cwd: string; off?: boolean };

/** Shares a skill of this person's, or sends back their edit of a shared one. */
export async function pushSkill(options: PushOptions): Promise<{ ok: boolean; text: string }> {
	try {
		return { ok: true, text: await push(options, options.env ?? process.env) };
	} catch (error) {
		return { ok: false, text: error instanceof Problem ? error.message : `Not sent: ${whyFailed(error)}` };
	}
}

async function push(options: PushOptions, env: NodeJS.ProcessEnv): Promise<string> {
	const skill = findSkill(options.what, env, options.cwd);
	const off = options.off || skillsOff(env);
	const front = readFrontmatter(skill.files.find((f) => f.path === SKILL_MD)?.content ?? '');
	const field = (key: string) => ('values' in front ? (front.values.get(key) ?? '') : '');
	const name = plainValue(field('name')) || basename(skill.path);
	const description = plainValue(field('description').replace(/^[|>][+-]?\n/, '').replaceAll('\n', ' '));
	const problem = ('problem' in front ? front.problem : null) ?? skillProblem(name, description, skill.files);
	if (problem) throw new Problem(`${skill.path} can't be shared: ${problem}.`);

	const library = await readLibrary(options).catch((error) => {
		throw error instanceof Problem ? new Problem(`Not sent: ${error.message}.`) : error;
	});
	const { marker } = skill;
	if (marker && marker.name !== name) {
		throw new Problem(
			`Not sent: ${skill.path} is the shared skill ${marker.name}, and a shared skill can't change its name. To share it as a new one, copy the folder to one called ${name}, push that, and put the old name back in this one.`
		);
	}
	if (marker && marker.team !== library.team) {
		throw new Problem(
			`Not sent: ${skill.path} was synced from another team. If it should be shared here too, copy the folder, delete ${MARKER} from the copy, and push that.`
		);
	}
	if (marker && !library.skills.some((s) => s.name === name)) {
		throw new Problem(
			`Not sent: ${name} is no longer shared. It was switched off or deleted on the dashboard. Either have it switched back on there and push again, or share yours as a new skill: copy ${skill.path} to a folder with another name, put that name in its ${SKILL_MD}, and push that.`
		);
	}
	if (marker && marker.digest === skill.digest) return `Nothing to send: ${name} is the same here as version ${marker.version}.`;

	const response = await ask(options, `/${name}`, {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ baseVersion: marker?.version ?? null, files: skill.files, note: options.note?.trim() || undefined })
	}).catch((error) => {
		throw error instanceof Problem ? new Problem(`Not sent: ${error.message}.`) : error;
	});
	const answer = (await response.json().catch(() => null)) as { version?: unknown; message?: unknown } | null;
	const now = library.skills.find((s) => s.name === name)?.version;
	if (response.status === 409) {
		throw new Problem(
			marker
				? `Not sent: ${name} has changed on the dashboard since version ${marker.version}${now ? ` (it is at version ${now})` : ''}. Move ${skill.path} somewhere outside your skills folders, run ${off ? '`skills on` and then ' : ''}\`skills sync\` to get the new one, make your change again in that, and push it.`
				: `Not sent: a skill called ${name} is already there${now ? `, at version ${now}` : ', perhaps switched off'}, and this folder did not come from it. Read it with read_skill. Then either improve that one with edit_skill, or give yours another name and push again.`
		);
	}
	if (!response.ok) {
		const said = typeof answer?.message === 'string' ? answer.message.replace(/\s+/g, ' ').slice(0, 500) : '';
		throw new Problem(`Not sent: ${said || `${refusal(response).message}.`}`);
	}

	const version = Number.isInteger(answer?.version) ? (answer!.version as number) : undefined;
	// The folder still counts as edited, so a sync can't touch its text. If the dashboard lists that
	// same text by now, the sync notes the new version in it, and it is followed again.
	const cache: SyncOptions['cache'] = {};
	if (!off) await syncSkills({ ...options, env, cache });
	const listed = marker && version ? await noteSent({ ...options, cache }, skill, marker, version) : undefined;
	const sent = `${name}${version ? ` as version ${version}` : ''}`;
	if (!marker) {
		return `Shared ${sent}. Your folder stays yours: it is not changed, and later edits on the dashboard won't reach it. To follow the shared one instead, move yours out of the way and run \`skills sync\`.`;
	}
	const unreached = "later edits on the dashboard won't reach";
	if (!skillFolders(env).some((f) => f.real && join(f.real, name) === skill.path)) {
		return `Sent ${sent}. This folder is not where shared skills are kept, so ${unreached} it.`;
	}
	const strict = readFolder(skill.path, () => false, marker.executable);
	if ('problem' in strict) return `Sent ${sent}. But ${unreached} this folder: ${strict.problem}.`;
	if (look(skill.path, library.team).kind === 'clean') {
		return `Sent ${sent}. ${off ? `Shared skills are off here, so ${unreached} this folder until you run \`skills on\`.` : 'This folder follows the shared one again.'}`;
	}
	const since =
		listed === null
			? 'It has been switched off or deleted there since'
			: listed && listed.digest !== skill.digest
				? `It has changed there again since (it is at version ${listed.version})`
				: 'Its new version could not be noted here';
	return `Sent ${sent}. ${since}, so this folder is left as it is, and ${unreached} it.`;
}

/**
 * Notes in a folder that what it holds is now [version], where a sync hasn't: syncing is off, the
 * folder is kept elsewhere, or it holds something a shared skill can't. Without that, the next
 * push from it would look like it was made from an old version.
 *
 * A folder with that note counts as an unedited copy, which a sync may remove or replace. So it is
 * made only while the dashboard still lists this very text. Answers what it lists, null for nothing,
 * or undefined when there was no need to ask or no answer.
 */
async function noteSent(options: SyncOptions, skill: Candidate, marker: Marker, version: number): Promise<Listed | null | undefined> {
	const mine = markerText(skill.path);
	if (readMarker(skill.path)?.version !== marker.version) return undefined;
	const library = await readLibrary(options).catch(() => null);
	if (library?.team !== marker.team) return undefined;
	const listed = library.skills.find((s) => s.name === marker.name) ?? null;
	if (!listed || listed.version < version || listed.digest !== skill.digest) return listed;
	const parent = dirname(skill.path);
	const lock = await takeLock(parent, Date.now() + (options.lockWaitMs ?? 5000)).catch(() => null);
	if (!lock) return listed;
	const run = join(parent, WORK, `new-${randomBytes(6).toString('hex')}`);
	try {
		recover(parent, lock.check);
		mkdirSync(run);
		const from = { dashboard: place(options.baseUrl), team: library.team };
		// Unless a sync got to it while we waited.
		if (markerText(skill.path) === mine) putMarker(skill.path, join(run, MARKER), markerFor(from, listed, marker.executable), lock);
	} catch {
		// Not noted, then: the folder stays as it was, which is safe.
	} finally {
		quietly(() => rmSync(run, { recursive: true, force: true }));
		lock.release();
	}
	return listed;
}
