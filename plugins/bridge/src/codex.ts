/**
 * The dashboard as a **doorbell for Codex**.
 *
 * Claude Code sessions are pushed messages by the channel or the monitor. Codex has neither, so
 * this is the same bridge with another mouth: `runBridge` does the reading, the backoff and the
 * deciding, and the doorbell puts a short nudge into a named Codex session.
 *
 * ```
 *   dashboard ──SSE /api/agent/stream──▶ doorbell (this file) ──app-server JSON-RPC──▶ Codex session
 * ```
 *
 * How the nudge gets in, best first:
 *
 * 1. **Live.** Codex's shared server (the app-server daemon) holds the session open. `turn/start`
 *    starts a turn on an idle session at once, and on a busy one it adds the text to the running
 *    turn (Codex calls this steering), which the model reads at its next step. Same as Claude's
 *    channel: no waiting for the turn to end.
 * 2. **Queue.** The session runs in its own process (a Codex window started without the daemon).
 *    The nudge goes on Codex's queue, which runs when the current turn ends. At most one nudge of
 *    ours sits there: a later event rewrites it ("3 new dashboard events…") instead of adding.
 * 3. **CLI.** No app-server at all (an old Codex): `codex queue`, at most once per
 *    {@link CLI_GAP_MS}.
 *
 * Which session: by name, or by folder ({@link DoorbellDeps.cwd}). A name stays on the old session
 * when someone starts a fresh one, and every nudge after that lands in a closed session. By folder,
 * the newest session there is looked up for each nudge, and nudges stuck in an older one are moved.
 *
 * Coalescing: while one nudge is on its way, more events only bump a counter, and the next nudge
 * says how many. A nudge carries no ids: it tells Codex to call `get_messages`, which shows
 * everything, so a nudge that says "3" is as good as three.
 *
 * Nothing here may crash the loop. A missing `codex`, a dead socket or a full queue is logged
 * and retried.
 */
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runBridge } from './bridge';
import { keepSkillsSynced, type HostedSkills } from './skills';
import { oneLine } from './monitor';
import { connectSocket, daemonSocketPath, parseEndpoint, RpcError, spawnStdio, type AppServer, type Endpoint } from './codex-rpc';

/** What Codex is told after one event, so it reads and answers on the dashboard. */
export const CODEX_SUFFIX = 'Call get_messages and answer in its thread.';
/** The same, after several. */
export const CODEX_SUFFIX_MANY = 'Call get_messages and answer each in its thread.';

/** Marks the queue entries this doorbell made, so it can find and rewrite its own. */
export const NUDGE_ID_PREFIX = 'wildware-feed-doorbell-';

/** How long one `codex queue` may take before it is given up on. */
export const QUEUE_TIMEOUT_MS = 8_000;

/** Events this close together go out as one nudge. */
export const BURST_MS = 150;

/** Waits before trying again after a nudge could not be delivered. */
export const RETRY_MS = [2_000, 5_000, 10_000, 30_000] as const;

/** The CLI path cannot see the queue, so it adds at most one nudge this often. */
export const CLI_GAP_MS = 30_000;

/** By folder: how often a nudge still waiting on a queue is checked for a newer session. */
export const SWEEP_MS = 30_000;

/** By folder: a nudge being moved is rung for again at most this often when no answer comes back. */
export const MOVE_TRIES = 3;

/** What a moved nudge says when the event it stood for is not known any more. */
export const MOVED_TEXT = 'Messages were left waiting in an older Codex session.';

/** Codex's queue is full. Something is already waiting there, so nothing is lost. */
const QUEUE_FULL = /cannot contain more than \d+ submissions/i;

/**
 * An app-server too old for the call. JSON-RPC has a code for it (-32601), but Codex answers
 * -32600 "Invalid request: unknown variant `thread/queue/list`".
 */
function lacksMethod(error: unknown): boolean {
	if (!(error instanceof RpcError)) return false;
	return error.code === -32601 || (error.code === -32600 && /unknown variant/i.test(error.message));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Session kinds a person can name; sub-agents are left out. */
const NAMEABLE_SOURCES = ['cli', 'vscode', 'exec', 'appServer'];

/** Session kinds that can be the one to ring in a folder: `codex exec` runs once and is gone. */
const FOLDER_SOURCES = ['cli', 'vscode', 'appServer'];

/** How many of a folder's sessions are looked at, newest first. */
const FOLDER_SESSIONS = 10;

/** Runs a program with an argv array, never a shell. Resolves with the exit code, or an error. */
export type Run = (file: string, args: string[]) => Promise<{ code: number; stderr: string }>;

export const defaultRun: Run = (file, args) =>
	new Promise((resolve) => {
		execFile(file, args, { timeout: QUEUE_TIMEOUT_MS, windowsHide: true }, (error, _stdout, stderr) => {
			if (!error) return resolve({ code: 0, stderr });
			const code = typeof error.code === 'number' ? error.code : 1;
			resolve({ code, stderr: stderr || error.message });
		});
	});

/** The words of one nudge: the event itself, or how many there were and the latest. */
export function nudgeText(count: number, latest: string): string {
	if (count <= 1) return `${oneLine(latest)} ${CODEX_SUFFIX}`;
	return `${count} new dashboard events. Latest: ${oneLine(latest, 200)} ${CODEX_SUFFIX_MANY}`;
}

/** The argv for `codex queue`, the last-resort path. */
export function queueArgs(thread: string, content: string, count = 1): string[] {
	return ['queue', '--thread', thread, '--message', nudgeText(count, content)];
}

function textInput(text: string) {
	return [{ type: 'text', text, text_elements: [] }];
}

/** The request went out and no answer came: it may have been acted on. */
function unanswered(error: unknown): boolean {
	return error instanceof RpcError && error.unanswered;
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** How many events a queued nudge of ours already stands for, read back from its text. */
function countIn(entry: { input?: { type?: string; text?: string }[] }): number {
	const text = entry.input?.find((item) => item.type === 'text')?.text ?? '';
	const match = /^(\d+) new dashboard events\./.exec(text);
	return match ? Number(match[1]) : 1;
}

/** The event a queued nudge of ours carries, without the words {@link nudgeText} put around it. */
function eventIn(entry: { input?: { type?: string; text?: string }[] }): string {
	let text = entry.input?.find((item) => item.type === 'text')?.text ?? '';
	for (const suffix of [CODEX_SUFFIX_MANY, CODEX_SUFFIX]) if (text.endsWith(suffix)) text = text.slice(0, -suffix.length);
	return text.replace(/^\d+ new dashboard events\. Latest: /, '').trim();
}

type QueueEntry = { id: string; clientUserMessageId?: string; input?: { type?: string; text?: string }[] };

/** Find a session's id from its name (or take an id as it is). Null when there is none. */
export async function resolveThread(server: AppServer, thread: string): Promise<string | null> {
	if (UUID.test(thread)) return thread;
	const page = await server.call('thread/list', {
		searchTerm: thread,
		limit: 50,
		sortKey: 'updated_at',
		sourceKinds: NAMEABLE_SOURCES,
		useStateDbOnly: true
	});
	const match = (page?.data ?? []).find((t: { name?: string | null }) => t.name === thread);
	return match?.id ?? null;
}

/** A folder as Codex records it: absolute, links followed. */
export function realFolder(path: string): string {
	const folder = resolvePath(path);
	try {
		return realpathSync(folder);
	} catch {
		return folder;
	}
}

type Session = {
	id: string;
	cwd?: string;
	source?: unknown;
	parentThreadId?: string | null;
	attachedToThreadId?: string | null;
	ephemeral?: boolean;
	createdAt?: number;
	updatedAt?: number;
	recencyAt?: number | null;
};

/**
 * The sessions in a folder, the one last used by a person first. Sub-agents and one-off runs are
 * left out.
 *
 * Ordered by `recency_at`: `updated_at` also moves when a turn ends, so an old session finishing
 * its work would come out ahead of the fresh one its owner has moved to.
 */
export async function folderSessions(server: AppServer, cwd: string): Promise<string[]> {
	const list = (sortKey: string) =>
		server.call('thread/list', { cwd, limit: FOLDER_SESSIONS, sortKey, sourceKinds: FOLDER_SOURCES, useStateDbOnly: true });
	let page;
	try {
		page = await list('recency_at');
	} catch (error) {
		if (server.closed || unanswered(error)) throw error;
		page = await list('updated_at'); // A Codex from before recency_at.
	}
	const main = (t: Session) => !t.parentThreadId && !t.attachedToThreadId && !t.ephemeral;
	const listed: Session[] = (page?.data ?? []).filter(main);
	const fresh = (await unlisted(server, new Set((page?.data ?? []).map((t: Session) => t.id)))).filter(
		(t) => main(t) && FOLDER_SOURCES.includes(t.source as string) && !!t.cwd && (t.cwd === cwd || realFolder(t.cwd) === cwd)
	);
	if (fresh.length === 0) return listed.map((t) => t.id);
	const used = (t: Session) => t.recencyAt ?? t.updatedAt ?? t.createdAt ?? 0;
	return [...fresh, ...listed].sort((a, b) => used(b) - used(a)).map((t) => t.id);
}

/** Sessions open in this app-server that `thread/list` leaves out: nothing was typed in them yet. */
async function unlisted(server: AppServer, known: Set<string>): Promise<Session[]> {
	let ids: string[];
	try {
		ids = (await server.call('thread/loaded/list', {}))?.data ?? [];
	} catch (error) {
		if (lacksMethod(error)) return [];
		throw error;
	}
	const reads = ids
		.filter((id) => !known.has(id))
		.map(async (id): Promise<Session | null> => {
			try {
				return (await server.call('thread/read', { threadId: id }))?.thread ?? null;
			} catch (error) {
				if (server.closed || unanswered(error)) throw error;
				return null; // Closed since the list was made.
			}
		});
	return (await Promise.all(reads)).filter((t): t is Session => t !== null);
}

/** What happened to one nudge, for the log and the tests. */
export type Route = 'started' | 'steered' | 'queued' | 'merged' | 'queue-full' | 'cli' | 'unconfirmed';
type Outcome = { route: Route } | { retryInMs: number };

export type DoorbellDeps = {
	/** The Codex session name (or id) to ring. */
	thread: string;
	/** Ring the newest session in this folder instead, whatever its name. */
	cwd?: string;
	/** Open the shared app-server. Throws when there is none. */
	connectDaemon: () => Promise<AppServer>;
	/** Start a private app-server for one delivery. Throws when Codex cannot. */
	connectLocal: () => Promise<AppServer>;
	/** Run `codex queue`. */
	runCli: (args: string[]) => Promise<{ code: number; stderr: string }>;
	log: (message: string) => void;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => () => void;
	burstMs?: number;
	/** Told after every nudge that went somewhere. */
	onDelivered?: (route: Route, count: number) => void;
};

/**
 * One doorbell: takes events with {@link ring}, sends at most one nudge at a time, and keeps
 * the connection to the shared app-server between nudges.
 */
export class Doorbell {
	private count = 0;
	private latest = '';
	private busy = false;
	private cancelTimer: (() => void) | null = null;
	private cancelSweep: (() => void) | null = null;
	private failures = 0;
	private daemon: AppServer | null = null;
	private lastCli = Number.NEGATIVE_INFINITY;
	private said = '';
	private stopped = false;
	/** Shutting down: send what is waiting once, and schedule nothing more. */
	private finishing = false;
	/** How many events each of our queue entries stands for, by entry id. */
	private readonly queued = new Map<string, number>();
	/** Entries being moved out of an older session, by id: how often they were rung for in the newest. */
	private readonly moving = new Map<string, number>();
	private idle: (() => void)[] = [];

	private readonly now: () => number;
	private readonly setTimer: (fn: () => void, ms: number) => () => void;
	private readonly burstMs: number;

	constructor(private readonly deps: DoorbellDeps) {
		this.now = deps.now ?? Date.now;
		this.setTimer =
			deps.setTimer ??
			((fn, ms) => {
				const timer = setTimeout(fn, ms);
				timer.unref?.();
				return () => clearTimeout(timer);
			});
		this.burstMs = deps.burstMs ?? BURST_MS;
	}

	/** One dashboard event. Returns at once; the nudge goes out in the background. */
	ring(content: string): void {
		if (this.stopped) return;
		this.count += 1;
		this.latest = content;
		this.schedule(this.burstMs);
	}

	/** By folder: pick up nudges an earlier run left in sessions that are closed now. */
	start(): void {
		this.scheduleSweep(0);
	}

	/** How many events are waiting for a nudge. */
	get waiting(): number {
		return this.count;
	}

	/** Resolves when nothing is in flight or scheduled. For tests and shutdown. */
	settled(): Promise<void> {
		if (!this.busy && !this.cancelTimer) return Promise.resolve();
		return new Promise((resolve) => this.idle.push(resolve));
	}

	/** Send what is still waiting, once, then stop. For shutdown. */
	async finish(): Promise<void> {
		this.finishing = true;
		this.cancelSweep?.();
		this.cancelSweep = null;
		this.cancelTimer?.();
		this.cancelTimer = null;
		while (this.busy) await new Promise<void>((resolve) => this.idle.push(resolve));
		if (this.count > 0) await this.flush();
		this.stop();
	}

	stop(): void {
		this.stopped = true;
		this.cancelSweep?.();
		this.cancelSweep = null;
		this.cancelTimer?.();
		this.cancelTimer = null;
		this.daemon?.close();
		this.daemon = null;
		this.wake();
	}

	private wake() {
		if (this.busy || this.cancelTimer) return;
		const waiting = this.idle;
		this.idle = [];
		for (const resolve of waiting) resolve();
	}

	private schedule(ms: number) {
		if (this.busy || this.cancelTimer || this.stopped || this.finishing) return;
		this.cancelTimer = this.setTimer(() => {
			this.cancelTimer = null;
			void this.flush();
		}, ms);
	}

	/** Send one nudge for everything waiting. Never throws. */
	async flush(): Promise<void> {
		if (this.busy || this.count === 0 || this.stopped) return this.wake();
		// Whatever was scheduled is being done now.
		this.cancelTimer?.();
		this.cancelTimer = null;
		this.busy = true;
		const count = this.count;
		const latest = this.latest;
		this.count = 0;
		let outcome: Outcome;
		try {
			outcome = await this.deliver(count, latest);
		} catch (error) {
			this.deps.log(`could not ring Codex: ${describe(error)}`);
			outcome = { retryInMs: RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)] };
		}
		this.busy = false;
		if ('route' in outcome) {
			this.failures = 0;
			this.deps.onDelivered?.(outcome.route, count);
			// Anything but a turn may be waiting on a queue.
			if (outcome.route !== 'started' && outcome.route !== 'steered') this.scheduleSweep(SWEEP_MS);
			if (this.count > 0) this.schedule(this.burstMs);
		} else {
			// Nothing went out: those events wait for the next try, with anything newer.
			this.count += count;
			this.failures += 1;
			this.schedule(outcome.retryInMs);
		}
		this.wake();
	}

	private scheduleSweep(ms: number) {
		if (!this.deps.cwd || this.cancelSweep || this.stopped || this.finishing) return;
		this.cancelSweep = this.setTimer(() => {
			this.cancelSweep = null;
			void this.sweep();
		}, ms);
	}

	/**
	 * By folder: move nudges of ours waiting in any session but the newest into the newest. A closed
	 * session never reads its queue, so they would wait there for ever. Runs again while a nudge is
	 * still waiting, as a newer session may start before it is read. Never throws.
	 */
	async sweep(): Promise<void> {
		const cwd = this.deps.cwd;
		if (!cwd || this.stopped || this.finishing) return;
		if (this.busy) return this.scheduleSweep(SWEEP_MS);
		this.busy = true;
		let again = false;
		try {
			again = await this.sweepOnce(cwd);
		} catch (error) {
			if (!lacksMethod(error)) {
				this.say(`could not check older Codex sessions: ${describe(error)}`);
				again = true;
			}
		} finally {
			this.busy = false;
		}
		if (again) this.scheduleSweep(SWEEP_MS);
		if (this.count > 0) this.schedule(this.burstMs);
		this.wake();
	}

	private async sweepOnce(cwd: string): Promise<boolean> {
		const daemon = await this.daemonConnection();
		if (daemon) {
			try {
				return await this.moveWaiting(daemon, cwd);
			} catch (error) {
				if (unanswered(error)) daemon.close();
				// Ringing may have opened a new connection by now; that one is kept.
				if (daemon.closed && this.daemon === daemon) this.daemon = null;
				// One left running from before an update has no queue; the installed Codex may.
				if (!lacksMethod(error)) throw error;
			}
		}
		const local = await this.deps.connectLocal();
		try {
			return await this.moveWaiting(local, cwd);
		} finally {
			local.close();
		}
	}

	/** One pass. True when a nudge is still waiting somewhere, so another pass is due. */
	private async moveWaiting(server: AppServer, cwd: string): Promise<boolean> {
		const [newest, ...older] = await folderSessions(server, cwd);
		if (!newest) return false;
		const stuck: { threadId: string; entry: QueueEntry }[] = [];
		for (const threadId of older) for (const entry of await this.ours(server, threadId)) stuck.push({ threadId, entry });
		if (stuck.length === 0) return (await this.ours(server, newest)).length > 0;

		// Those already rung for only need taking back.
		const unrung = stuck.filter(({ entry }) => (this.moving.get(entry.id) ?? 0) < MOVE_TRIES);
		let waiting = false;
		if (unrung.length > 0) {
			const count = unrung.reduce((sum, { entry }) => sum + (this.queued.get(entry.id) ?? countIn(entry)), 0);
			this.deps.log(`moving ${count} waiting ${count === 1 ? 'event' : 'events'} from an older Codex session to the newest one`);
			// Ring first, take back after: a crash in between makes a second nudge, never none.
			const outcome = await this.deliver(count, eventIn(unrung[0].entry) || MOVED_TEXT, newest);
			if (!('route' in outcome)) return true;
			const sure = outcome.route !== 'unconfirmed';
			for (const { entry } of unrung) this.moving.set(entry.id, sure ? MOVE_TRIES : (this.moving.get(entry.id) ?? 0) + 1);
			if (!sure) return true;
			this.deps.onDelivered?.(outcome.route, count);
			waiting = outcome.route !== 'started' && outcome.route !== 'steered';
		} else {
			waiting = (await this.ours(server, newest)).length > 0;
		}
		for (const { threadId, entry } of stuck) {
			try {
				await server.call('thread/queue/delete', { threadId, queuedSubmissionId: entry.id });
			} catch (error) {
				if (server.closed || unanswered(error)) throw error;
				this.say(`could not take a nudge back from an older Codex session: ${describe(error)}`);
				waiting = true;
				continue;
			}
			this.queued.delete(entry.id);
			this.moving.delete(entry.id);
		}
		return waiting;
	}

	/** The nudges this doorbell (or an earlier run of it) left on a session's queue. */
	private async ours(server: AppServer, id: string): Promise<QueueEntry[]> {
		const list = await server.call('thread/queue/list', { threadId: id, limit: 100 });
		const entries: QueueEntry[] = list?.data ?? [];
		return entries.filter((entry) => entry.clientUserMessageId?.startsWith(NUDGE_ID_PREFIX));
	}

	/** The session to ring now: the newest in the folder, or the one with the name. */
	private async target(server: AppServer): Promise<string | null> {
		if (!this.deps.cwd) return resolveThread(server, this.deps.thread);
		return (await folderSessions(server, this.deps.cwd))[0] ?? null;
	}

	/** Say a thing once, until the doorbell's situation changes. */
	private say(message: string) {
		if (message === this.said) return;
		this.said = message;
		this.deps.log(message);
	}

	private backoff(): Outcome {
		return { retryInMs: RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)] };
	}

	private async daemonConnection(): Promise<AppServer | null> {
		if (this.daemon && !this.daemon.closed) return this.daemon;
		this.daemon = null;
		let opened: AppServer;
		try {
			opened = await this.deps.connectDaemon();
		} catch {
			return null;
		}
		if (this.stopped) {
			opened.close();
			return null;
		}
		this.daemon = opened;
		return opened;
	}

	/** Ring for `count` events, in session `to` or else the one {@link target} finds. */
	private async deliver(count: number, latest: string, to?: string): Promise<Outcome> {
		const text = nudgeText(count, latest);
		const daemon = await this.daemonConnection();
		if (daemon) {
			try {
				return await this.throughDaemon(daemon, count, latest, text, to);
			} catch (error) {
				// A server that did not answer is dropped; the next delivery reconnects.
				if (unanswered(error)) daemon.close();
				if (daemon.closed) this.daemon = null;
				this.deps.log(`the Codex app-server failed (${describe(error)}); trying the queue`);
			}
		}

		let local: AppServer | null = null;
		try {
			local = await this.deps.connectLocal();
		} catch (error) {
			this.say(`no Codex app-server (${describe(error)}); using codex queue`);
		}
		if (local) {
			try {
				const id = to ?? (await this.target(local));
				if (!id) return this.missing();
				this.say(
					'no shared Codex app-server is running, so messages wait for the current turn to end. ' +
						'For instant delivery start one (codex app-server daemon start) and restart the Codex session.'
				);
				return await this.queue(local, id, count, latest);
			} catch (error) {
				if (!lacksMethod(error)) {
					this.deps.log(`queueing through codex app-server failed: ${describe(error)}`);
					return this.backoff();
				}
				this.say('this Codex has no queue methods on its app-server; using codex queue');
			} finally {
				local.close();
			}
		}
		return this.throughCli(count, latest);
	}

	private missing(): Outcome {
		if (this.deps.cwd) this.say(`no Codex session in ${this.deps.cwd} yet. Start one there.`);
		else this.say(`no Codex session named "${this.deps.thread}". Name it in Codex with /rename ${this.deps.thread}.`);
		return { retryInMs: RETRY_MS[RETRY_MS.length - 1] };
	}

	private async throughDaemon(daemon: AppServer, count: number, latest: string, text: string, to?: string): Promise<Outcome> {
		const id = to ?? (await this.target(daemon));
		if (!id) return this.missing();
		const read = await daemon.call('thread/read', { threadId: id });
		const status: string | undefined = read?.thread?.status?.type;
		if (status === 'idle' || status === 'active') {
			try {
				// On an idle session this starts a turn; on a busy one it joins the running turn.
				await daemon.call('turn/start', {
					threadId: id,
					input: textInput(text),
					clientUserMessageId: `${NUDGE_ID_PREFIX}${randomUUID()}`
				});
				this.say('connected to the Codex app-server: messages go straight into the session, mid-turn too');
				return { route: status === 'active' ? 'steered' : 'started' };
			} catch (error) {
				if (unanswered(error)) return this.unconfirmed(daemon, error);
				if (daemon.closed) throw error;
				this.deps.log(`could not start or join a turn (${describe(error)}); queueing instead`);
			}
		} else {
			this.say(
				`the Codex session ${this.deps.cwd ? `in ${this.deps.cwd}` : `"${this.deps.thread}"`} is not open in the shared app-server, so messages wait for its turn to end. ` +
					'Restart it while the daemon runs (or with --remote unix://) for instant delivery.'
			);
		}
		return this.queue(daemon, id, count, latest);
	}

	/**
	 * A nudge went out but no answer came back. Codex may well have it, so it is not sent again
	 * another way (that could make two). The connection is dropped so the next one is fresh.
	 */
	private unconfirmed(server: AppServer, error: unknown): Outcome {
		server.close();
		if (this.daemon === server) this.daemon = null;
		this.deps.log(`no answer from the Codex app-server (${describe(error)}); the nudge may have arrived, so it is not resent. The next event rings again.`);
		return { route: 'unconfirmed' };
	}

	/** Put a nudge on Codex's queue, or rewrite the one of ours already there. */
	private async queue(server: AppServer, id: string, count: number, latest: string): Promise<Outcome> {
		const list = await server.call('thread/queue/list', { threadId: id, limit: 100 });
		const entries: { id: string; clientUserMessageId?: string }[] = list?.data ?? [];
		// Entries Codex has run or dropped are forgotten.
		const present = new Set(entries.map((entry) => entry.id));
		for (const known of this.queued.keys()) if (!present.has(known)) this.queued.delete(known);
		const mine = entries.find((entry) => entry.clientUserMessageId?.startsWith(NUDGE_ID_PREFIX));
		if (mine) {
			const total = (this.queued.get(mine.id) ?? countIn(mine)) + count;
			try {
				await server.call('thread/queue/update', {
					threadId: id,
					queuedSubmissionId: mine.id,
					input: textInput(nudgeText(total, latest))
				});
			} catch (error) {
				if (unanswered(error)) return this.unconfirmed(server, error);
				throw error;
			}
			this.queued.set(mine.id, total);
			return { route: 'merged' };
		}
		try {
			const added = await server.call('thread/queue/add', {
				threadId: id,
				input: textInput(nudgeText(count, latest)),
				clientUserMessageId: `${NUDGE_ID_PREFIX}${randomUUID()}`
			});
			const entry = added?.queuedSubmission?.id;
			if (entry) this.queued.set(entry, count);
			return { route: 'queued' };
		} catch (error) {
			if (unanswered(error)) return this.unconfirmed(server, error);
			if (QUEUE_FULL.test(describe(error))) {
				this.deps.log('Codex\'s queue is full; it already has messages waiting, so this one is covered by them');
				return { route: 'queue-full' };
			}
			throw error;
		}
	}

	private async throughCli(count: number, latest: string): Promise<Outcome> {
		if (this.deps.cwd) {
			// `codex queue` takes a name or id, and without an app-server the folder's newest is unknown.
			this.say('following a folder needs a Codex with app-server queue support; update Codex, or leave out --cwd to ring a session by name');
			return this.backoff();
		}
		const since = this.now() - this.lastCli;
		if (since < CLI_GAP_MS) return { retryInMs: CLI_GAP_MS - since };
		let result: { code: number; stderr: string };
		try {
			result = await this.deps.runCli(queueArgs(this.deps.thread, latest, count));
		} catch (error) {
			this.deps.log(`codex queue failed: ${describe(error)}`);
			return this.backoff();
		}
		if (result.code === 0) {
			this.lastCli = this.now();
			return { route: 'cli' };
		}
		if (QUEUE_FULL.test(result.stderr)) {
			this.lastCli = this.now();
			this.deps.log('Codex\'s queue is full; it already has messages waiting, so this one is covered by them');
			return { route: 'queue-full' };
		}
		this.deps.log(`codex queue failed (exit ${result.code}): ${result.stderr.trim().split('\n')[0] ?? ''}`);
		return this.backoff();
	}
}

export type DoorbellOptions = {
	baseUrl: string;
	token: string;
	/** The Codex session name (or id) to ring. */
	thread: string;
	/** Ring the newest session in this folder instead, whatever its name. */
	cwd?: string;
	/** The Codex program. Defaults to `codex`. */
	codex?: string;
	/** The shared app-server: `unix://`, `unix://PATH` or `ws://host:port`. Defaults to the daemon's socket. */
	remote?: string;
	/** Test seam: how a program runs. */
	run?: Run;
	/** Test seam: opening the shared app-server. */
	connectDaemon?: () => Promise<AppServer>;
	/** Test seam: starting a private app-server. */
	connectLocal?: () => Promise<AppServer>;
	/** Test seam: diagnostics. Defaults to stderr. */
	log?: (message: string) => void;
	fetch?: typeof globalThis.fetch;
	sleep?: (ms: number) => Promise<void>;
	signal?: AbortSignal;
	burstMs?: number;
	onDelivered?: (route: Route, count: number) => void;
	/** Keep the team's shared skills synced meanwhile (`./skills.ts`). It never rings the session. */
	skills?: HostedSkills;
};

/** Read the dashboard until stopped, ringing the Codex session for what arrives. */
export async function runDoorbell(options: DoorbellOptions): Promise<void> {
	const run = options.run ?? defaultRun;
	const codex = options.codex ?? 'codex';
	const log =
		options.log ?? ((message: string) => process.stderr.write(`agent-dashboard doorbell: ${message}\n`));
	const endpoint: Endpoint =
		(options.remote ? parseEndpoint(options.remote) : null) ?? { kind: 'unix', path: daemonSocketPath() };

	const bell = new Doorbell({
		thread: options.thread,
		cwd: options.cwd,
		connectDaemon: options.connectDaemon ?? (() => connectSocket(endpoint)),
		connectLocal: options.connectLocal ?? (() => spawnStdio(codex)),
		runCli: (args) => run(codex, args),
		log,
		burstMs: options.burstMs,
		onDelivered: options.onDelivered
	});

	const { baseUrl, token, fetch } = options;
	const skills = options.skills && keepSkillsSynced({ baseUrl, token, fetch, log, ...options.skills });
	bell.start();
	try {
		await runBridge({
			baseUrl,
			token,
			fetch,
			onSkillUpdated: skills?.changed,
			sleep: options.sleep,
			signal: options.signal,
			log,
			notify: async (content) => bell.ring(content)
		});
		await bell.finish();
	} finally {
		skills?.stop();
		bell.stop();
	}
}
