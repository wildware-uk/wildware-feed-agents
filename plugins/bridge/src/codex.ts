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
 * Coalescing: while one nudge is on its way, more events only bump a counter, and the next nudge
 * says how many. A nudge carries no ids: it tells Codex to call `get_messages`, which shows
 * everything, so a nudge that says "3" is as good as three.
 *
 * Nothing here may crash the loop. A missing `codex`, a dead socket or a full queue is logged
 * and retried.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { runBridge } from './bridge';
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

/** Codex's queue is full. Something is already waiting there, so nothing is lost. */
const QUEUE_FULL = /cannot contain more than \d+ submissions/i;

/** JSON-RPC "method not found": an app-server too old for the queue. */
const METHOD_NOT_FOUND = -32601;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Session kinds a person can name; sub-agents are left out. */
const NAMEABLE_SOURCES = ['cli', 'vscode', 'exec', 'appServer'];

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

/** What happened to one nudge, for the log and the tests. */
export type Route = 'started' | 'steered' | 'queued' | 'merged' | 'queue-full' | 'cli' | 'unconfirmed';
type Outcome = { route: Route } | { retryInMs: number };

export type DoorbellDeps = {
	/** The Codex session name (or id) to ring. */
	thread: string;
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
	private failures = 0;
	private daemon: AppServer | null = null;
	private lastCli = Number.NEGATIVE_INFINITY;
	private said = '';
	private stopped = false;
	/** Shutting down: send what is waiting once, and schedule nothing more. */
	private finishing = false;
	/** How many events each of our queue entries stands for, by entry id. */
	private readonly queued = new Map<string, number>();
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
		this.cancelTimer?.();
		this.cancelTimer = null;
		while (this.busy) await new Promise<void>((resolve) => this.idle.push(resolve));
		if (this.count > 0) await this.flush();
		this.stop();
	}

	stop(): void {
		this.stopped = true;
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
			if (this.count > 0) this.schedule(this.burstMs);
		} else {
			// Nothing went out: those events wait for the next try, with anything newer.
			this.count += count;
			this.failures += 1;
			this.schedule(outcome.retryInMs);
		}
		this.wake();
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

	private async deliver(count: number, latest: string): Promise<Outcome> {
		const text = nudgeText(count, latest);
		const daemon = await this.daemonConnection();
		if (daemon) {
			try {
				return await this.throughDaemon(daemon, count, latest, text);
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
				const id = await resolveThread(local, this.deps.thread);
				if (!id) return this.missing();
				this.say(
					'no shared Codex app-server is running, so messages wait for the current turn to end. ' +
						'For instant delivery start one (codex app-server daemon start) and restart the Codex session.'
				);
				return await this.queue(local, id, count, latest);
			} catch (error) {
				if (!(error instanceof RpcError && error.code === METHOD_NOT_FOUND)) {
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
		this.say(`no Codex session named "${this.deps.thread}". Name it in Codex with /rename ${this.deps.thread}.`);
		return { retryInMs: RETRY_MS[RETRY_MS.length - 1] };
	}

	private async throughDaemon(daemon: AppServer, count: number, latest: string, text: string): Promise<Outcome> {
		const id = await resolveThread(daemon, this.deps.thread);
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
				`the Codex session "${this.deps.thread}" is not open in the shared app-server, so messages wait for its turn to end. ` +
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
		connectDaemon: options.connectDaemon ?? (() => connectSocket(endpoint)),
		connectLocal: options.connectLocal ?? (() => spawnStdio(codex)),
		runCli: (args) => run(codex, args),
		log,
		burstMs: options.burstMs,
		onDelivered: options.onDelivered
	});

	try {
		await runBridge({
			baseUrl: options.baseUrl,
			token: options.token,
			fetch: options.fetch,
			sleep: options.sleep,
			signal: options.signal,
			log,
			notify: async (content) => bell.ring(content)
		});
		await bell.finish();
	} finally {
		bell.stop();
	}
}
