import { describe, expect, it, vi } from 'vitest';
import {
	CLI_GAP_MS,
	CODEX_SUFFIX,
	CODEX_SUFFIX_MANY,
	Doorbell,
	MOVE_TRIES,
	NUDGE_ID_PREFIX,
	nudgeText,
	queueArgs,
	RETRY_MS,
	realFolder,
	runDoorbell,
	SWEEP_MS,
	type DoorbellDeps,
	type Route
} from './codex';
import { RpcError, type AppServer } from './codex-rpc';
import { doorbellConnection } from './cli';

const THREAD_ID = '01a270d7-c87c-7700-8617-7ebdd70166d5';

type Handler = (params: any) => unknown;

/** A pretend Codex app-server: answers by method, remembers every call. */
class FakeServer implements AppServer {
	calls: { method: string; params: any }[] = [];
	closed = false;
	constructor(private readonly handlers: Record<string, Handler>) {}
	async call(method: string, params: any) {
		this.calls.push({ method, params });
		const handler = this.handlers[method];
		if (!handler) throw new RpcError(`unknown method ${method}`, -32601);
		return handler(params);
	}
	close() {
		this.closed = true;
	}
	sent(method: string) {
		return this.calls.filter((c) => c.method === method).map((c) => c.params);
	}
}

/** A session named "example" in the given state, on a server that takes turns and queue entries. */
function server(status: 'idle' | 'active' | 'notLoaded', extra: Record<string, Handler> = {}) {
	return new FakeServer({
		'thread/list': () => ({ data: [{ id: THREAD_ID, name: 'example' }], nextCursor: null }),
		'thread/read': () => ({ thread: { id: THREAD_ID, status: { type: status } } }),
		'turn/start': () => ({ turn: { id: 'turn-1', status: 'inProgress' } }),
		'thread/queue/list': () => ({ data: [], nextCursor: null }),
		'thread/queue/add': (p) => ({ queuedSubmission: { id: 'q-1', clientUserMessageId: p.clientUserMessageId, input: p.input } }),
		'thread/queue/update': (p) => ({ queuedSubmission: { id: p.queuedSubmissionId } }),
		...extra
	});
}

/** Timers that only fire when a test says so. */
function manualTimers() {
	const scheduled: { fn: () => void; ms: number; live: boolean }[] = [];
	return {
		scheduled,
		setTimer: (fn: () => void, ms: number) => {
			const timer = { fn, ms, live: true };
			scheduled.push(timer);
			return () => {
				timer.live = false;
			};
		},
		live: () => scheduled.filter((t) => t.live)
	};
}

function bell(overrides: Partial<DoorbellDeps> = {}) {
	const logs: string[] = [];
	const routes: [Route, number][] = [];
	const timers = manualTimers();
	const doorbell = new Doorbell({
		thread: 'example',
		connectDaemon: async () => {
			throw new Error('connect ENOENT');
		},
		connectLocal: async () => {
			throw new Error('spawn codex ENOENT');
		},
		runCli: async () => ({ code: 0, stderr: '' }),
		log: (m) => logs.push(m),
		setTimer: timers.setTimer,
		onDelivered: (route, count) => routes.push([route, count]),
		...overrides
	});
	return { doorbell, logs, routes, timers };
}

const text = (params: any) => params.input[0].text as string;

describe('live: the session is open in the shared app-server', () => {
	it('starts a turn on an idle session', async () => {
		const daemon = server('idle');
		const { doorbell, routes } = bell({ connectDaemon: async () => daemon });

		doorbell.ring('From the owner: hello');
		await doorbell.flush();

		expect(routes).toEqual([['started', 1]]);
		const [turn] = daemon.sent('turn/start');
		expect(turn.threadId).toBe(THREAD_ID);
		expect(text(turn)).toBe(`From the owner: hello ${CODEX_SUFFIX}`);
		expect(turn.clientUserMessageId.startsWith(NUDGE_ID_PREFIX)).toBe(true);
		expect(daemon.sent('thread/queue/add')).toHaveLength(0);
	});

	it('steers into a running turn instead of queueing', async () => {
		const daemon = server('active');
		const { doorbell, routes } = bell({ connectDaemon: async () => daemon });

		doorbell.ring('From the owner: stop and look');
		await doorbell.flush();

		expect(routes).toEqual([['steered', 1]]);
		expect(daemon.sent('turn/start')).toHaveLength(1);
		expect(daemon.sent('thread/queue/add')).toHaveLength(0);
	});

	it('takes a session id as it is', async () => {
		const daemon = server('idle');
		const { doorbell } = bell({ thread: THREAD_ID, connectDaemon: async () => daemon });

		doorbell.ring('x');
		await doorbell.flush();

		expect(daemon.sent('thread/list')).toHaveLength(0);
		expect(daemon.sent('turn/start')[0].threadId).toBe(THREAD_ID);
	});

	it('keeps one connection between nudges', async () => {
		const daemon = server('idle');
		const connect = vi.fn(async () => daemon);
		const { doorbell } = bell({ connectDaemon: connect });

		for (const n of [1, 2, 3]) {
			doorbell.ring(`event ${n}`);
			await doorbell.flush();
		}

		expect(connect).toHaveBeenCalledTimes(1);
		expect(daemon.sent('turn/start')).toHaveLength(3);
	});

	it('reconnects after the app-server drops', async () => {
		const first = server('idle');
		const second = server('active');
		const connect = vi.fn<() => Promise<AppServer>>().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
		const { doorbell, routes } = bell({ connectDaemon: connect });

		doorbell.ring('one');
		await doorbell.flush();
		first.closed = true; // the daemon restarted
		doorbell.ring('two');
		await doorbell.flush();

		expect(connect).toHaveBeenCalledTimes(2);
		expect(routes).toEqual([
			['started', 1],
			['steered', 1]
		]);
	});

	it('falls back to the queue when the connection dies mid-call', async () => {
		let daemon: FakeServer;
		daemon = server('idle', {
			'turn/start': () => {
				daemon.closed = true;
				throw new RpcError('the app-server closed the connection', null);
			}
		});
		const local = server('notLoaded');
		const { doorbell, routes } = bell({ connectDaemon: async () => daemon, connectLocal: async () => local });

		doorbell.ring('x');
		await doorbell.flush();

		expect(routes).toEqual([['queued', 1]]);
		expect(local.closed).toBe(true);
	});
});

describe('no answer from the app-server', () => {
	const timeout = (method: string) => () => {
		throw new RpcError(`${method} timed out after 10000ms`, null, true);
	};

	it('takes a turn/start with no answer as maybe delivered: no second nudge, fresh connection next time', async () => {
		const first = server('active', { 'turn/start': timeout('turn/start') });
		const second = server('idle');
		const connect = vi.fn<() => Promise<AppServer>>().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
		const local = server('notLoaded');
		const { doorbell, routes, timers } = bell({ connectDaemon: connect, connectLocal: async () => local });

		doorbell.ring('one');
		await doorbell.flush();

		expect(routes).toEqual([['unconfirmed', 1]]);
		expect(first.closed).toBe(true);
		expect(first.sent('thread/queue/add')).toHaveLength(0);
		expect(local.calls).toHaveLength(0);
		expect(timers.live()).toHaveLength(0);

		doorbell.ring('two');
		await doorbell.flush();
		expect(connect).toHaveBeenCalledTimes(2);
		expect(routes.at(-1)).toEqual(['started', 1]);
	});

	it('drops the connection after a read times out and reconnects next time', async () => {
		const first = server('idle', { 'thread/read': timeout('thread/read') });
		const second = server('idle');
		const connect = vi.fn<() => Promise<AppServer>>().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
		const { doorbell } = bell({ connectDaemon: connect, connectLocal: async () => server('notLoaded') });

		doorbell.ring('one');
		await doorbell.flush();
		expect(first.closed).toBe(true);

		doorbell.ring('two');
		await doorbell.flush();
		expect(connect).toHaveBeenCalledTimes(2);
		expect(second.sent('turn/start')).toHaveLength(1);
	});

	it('does not add a second queue entry when queue/add got no answer', async () => {
		const daemon = server('notLoaded', { 'thread/queue/add': timeout('thread/queue/add') });
		const local = server('notLoaded');
		const { doorbell, routes } = bell({ connectDaemon: async () => daemon, connectLocal: async () => local });

		doorbell.ring('x');
		await doorbell.flush();

		expect(routes).toEqual([['unconfirmed', 1]]);
		expect(local.calls).toHaveLength(0);
	});
});

describe('shutting down', () => {
	it('finish() ends even when the last delivery fails and wants a retry', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const runCli = vi.fn(async () => {
			await gate;
			return { code: 1, stderr: 'boom' };
		});
		const { doorbell, timers } = bell({ runCli });

		doorbell.ring('x');
		const inFlight = doorbell.flush();
		await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(1));
		const finished = doorbell.finish();
		release();
		await inFlight;
		const result = await Promise.race([finished.then(() => 'done'), new Promise((r) => setTimeout(() => r('hung'), 1_000))]);

		expect(result).toBe('done');
		expect(timers.live()).toHaveLength(0);
	});

	it('closes a connection that opens after stop()', async () => {
		let release!: (server: AppServer) => void;
		const daemon = server('idle');
		const { doorbell } = bell({ connectDaemon: () => new Promise<AppServer>((resolve) => (release = resolve)) });

		doorbell.ring('x');
		const flushing = doorbell.flush();
		await vi.waitFor(() => expect(release).toBeTypeOf('function'));
		doorbell.stop();
		release(daemon);
		await flushing;

		expect(daemon.closed).toBe(true);
		expect(daemon.sent('turn/start')).toHaveLength(0);
	});

	it('forgets queue entries Codex has already run', async () => {
		let entries: any[] = [];
		const daemon = server('notLoaded', {
			'thread/queue/list': () => ({ data: entries }),
			'thread/queue/add': (p) => {
				const entry = { id: `q-${entries.length + 1}`, clientUserMessageId: p.clientUserMessageId, input: p.input };
				entries.push(entry);
				return { queuedSubmission: entry };
			}
		});
		const { doorbell } = bell({ connectDaemon: async () => daemon });
		const known = () => (doorbell as unknown as { queued: Map<string, number> }).queued;

		doorbell.ring('one');
		await doorbell.flush();
		expect([...known().keys()]).toEqual(['q-1']);

		entries = []; // Codex ran it
		doorbell.ring('two');
		await doorbell.flush();
		expect([...known().keys()]).toEqual(['q-1']); // the new entry, after the old one was forgotten
		expect(known().get('q-1')).toBe(1);
	});
});

describe('coalescing', () => {
	it('sends one nudge with a count for a burst', async () => {
		const daemon = server('active');
		const { doorbell, timers } = bell({ connectDaemon: async () => daemon });

		doorbell.ring('first');
		doorbell.ring('second');
		doorbell.ring('From the owner: third');
		expect(timers.live()).toHaveLength(1);
		await doorbell.flush();

		const sent = daemon.sent('turn/start');
		expect(sent).toHaveLength(1);
		expect(text(sent[0])).toBe(`3 new dashboard events. Latest: From the owner: third ${CODEX_SUFFIX_MANY}`);
	});

	it('holds events that arrive while a nudge is on its way, then sends one for all of them', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let calls = 0;
		const daemon = server('active', {
			'turn/start': async () => {
				calls += 1;
				if (calls === 1) await gate;
				return { turn: { id: 'turn-1' } };
			}
		});
		const { doorbell, routes } = bell({ connectDaemon: async () => daemon });

		doorbell.ring('one');
		const first = doorbell.flush();
		await vi.waitFor(() => expect(calls).toBe(1));
		for (const n of [2, 3, 4, 5]) doorbell.ring(`event ${n}`);
		await doorbell.flush(); // busy: does nothing
		expect(daemon.sent('turn/start')).toHaveLength(1);
		release();
		await first;
		await doorbell.flush();

		const sent = daemon.sent('turn/start');
		expect(sent).toHaveLength(2);
		expect(text(sent[1])).toBe(`4 new dashboard events. Latest: event 5 ${CODEX_SUFFIX_MANY}`);
		expect(routes).toEqual([
			['steered', 1],
			['steered', 4]
		]);
	});
});

describe('queue: the session runs outside the shared app-server', () => {
	it('adds one nudge to the queue', async () => {
		const daemon = server('notLoaded');
		const { doorbell, routes } = bell({ connectDaemon: async () => daemon });

		doorbell.ring('From the owner: hi');
		await doorbell.flush();

		expect(routes).toEqual([['queued', 1]]);
		expect(daemon.sent('turn/start')).toHaveLength(0);
		expect(text(daemon.sent('thread/queue/add')[0])).toBe(`From the owner: hi ${CODEX_SUFFIX}`);
	});

	it('rewrites its own unread nudge instead of adding another', async () => {
		const queued = {
			id: 'q-7',
			clientUserMessageId: `${NUDGE_ID_PREFIX}abc`,
			input: [{ type: 'text', text: `2 new dashboard events. Latest: x ${CODEX_SUFFIX_MANY}` }]
		};
		const someoneElses = { id: 'q-1', clientUserMessageId: 'tui-1', input: [{ type: 'text', text: 'do the thing' }] };
		const daemon = server('notLoaded', { 'thread/queue/list': () => ({ data: [someoneElses, queued], nextCursor: null }) });
		const { doorbell, routes } = bell({ connectDaemon: async () => daemon });

		doorbell.ring('From the owner: and another');
		await doorbell.flush();

		expect(routes).toEqual([['merged', 1]]);
		expect(daemon.sent('thread/queue/add')).toHaveLength(0);
		const [update] = daemon.sent('thread/queue/update');
		expect(update.queuedSubmissionId).toBe('q-7');
		expect(text(update)).toBe(`3 new dashboard events. Latest: From the owner: and another ${CODEX_SUFFIX_MANY}`);
	});

	it('takes a full queue as already pending, without crashing or retrying', async () => {
		const daemon = server('notLoaded', {
			'thread/queue/add': () => {
				throw new RpcError('thread/queue/add failed: queue cannot contain more than 100 submissions', -32600);
			}
		});
		const { doorbell, routes, logs, timers } = bell({ connectDaemon: async () => daemon });

		doorbell.ring('x');
		await doorbell.flush();

		expect(routes).toEqual([['queue-full', 1]]);
		expect(doorbell.waiting).toBe(0);
		expect(timers.live()).toHaveLength(0);
		expect(logs.some((l) => l.includes('queue is full'))).toBe(true);
	});

	it('queues through a private app-server when no daemon runs, and closes it', async () => {
		const local = server('notLoaded');
		const { doorbell, routes, logs } = bell({ connectLocal: async () => local });

		doorbell.ring('x');
		await doorbell.flush();

		expect(routes).toEqual([['queued', 1]]);
		expect(local.closed).toBe(true);
		expect(local.sent('turn/start')).toHaveLength(0);
		expect(logs.some((l) => l.includes('codex app-server daemon start'))).toBe(true);
	});

	it('waits and retries when the session has no such name', async () => {
		const daemon = server('idle', { 'thread/list': () => ({ data: [{ id: 'other', name: 'example-2' }], nextCursor: null }) });
		const { doorbell, routes, logs, timers } = bell({ connectDaemon: async () => daemon });

		doorbell.ring('x');
		await doorbell.flush();

		expect(routes).toEqual([]);
		expect(doorbell.waiting).toBe(1);
		expect(timers.live().map((t) => t.ms)).toEqual([RETRY_MS[RETRY_MS.length - 1]]);
		expect(logs.some((l) => l.includes('/rename example'))).toBe(true);
	});
});

describe('by folder: the newest session there', () => {
	const OLD = '00000000-0000-7000-8000-00000000000a';
	const NEW = '00000000-0000-7000-8000-00000000000b';

	/** A folder whose sessions (newest first) and queues change as the test goes. */
	function folder(sessions: { id: string; name?: string; parentThreadId?: string }[]) {
		const queues = new Map<string, any[]>();
		const of = (id: string) => queues.get(id) ?? [];
		let next = 0;
		const app = server('notLoaded', {
			'thread/list': () => ({ data: sessions }),
			'thread/queue/list': (p) => ({ data: of(p.threadId) }),
			'thread/queue/add': (p) => {
				const entry = { id: `q-${++next}`, clientUserMessageId: p.clientUserMessageId, input: p.input };
				queues.set(p.threadId, [...of(p.threadId), entry]);
				return { queuedSubmission: entry };
			},
			'thread/queue/delete': (p) => {
				const before = of(p.threadId);
				const after = before.filter((e) => e.id !== p.queuedSubmissionId);
				queues.set(p.threadId, after);
				return { deleted: after.length < before.length };
			}
		});
		return { app, sessions, queues, of };
	}

	const nudge = (id: string, body: string) => ({ id, clientUserMessageId: `${NUDGE_ID_PREFIX}${id}`, input: [{ type: 'text', text: body }] });

	it('rings the newest session, even when an older one has the name', async () => {
		const f = folder([{ id: NEW, name: 'Another name' }, { id: OLD, name: 'example' }]);
		const { doorbell } = bell({ cwd: '/work/agent', connectDaemon: async () => f.app });

		doorbell.ring('From the owner: hi');
		await doorbell.flush();

		expect(f.of(NEW)).toHaveLength(1);
		expect(f.of(OLD)).toHaveLength(0);
		const [list] = f.app.sent('thread/list');
		expect(list).toMatchObject({ cwd: '/work/agent', sortKey: 'recency_at' });
		expect(list.sourceKinds).not.toContain('exec');
	});

	it('leaves sub-agents out', async () => {
		const f = folder([{ id: OLD, parentThreadId: NEW }, { id: NEW }]);
		const { doorbell } = bell({ cwd: '/work/agent', connectDaemon: async () => f.app });

		doorbell.ring('x');
		await doorbell.flush();

		expect(f.of(NEW)).toHaveLength(1);
	});

	it('moves a waiting nudge when a fresh session starts before it is read', async () => {
		const f = folder([{ id: OLD, name: 'example' }]);
		const { doorbell, timers } = bell({ cwd: '/work/agent', connectDaemon: async () => f.app });
		doorbell.ring('From the owner: hi');
		await doorbell.flush();
		expect(timers.live().map((t) => t.ms)).toContain(SWEEP_MS);

		f.sessions.unshift({ id: NEW });
		await doorbell.sweep();
		await doorbell.flush();

		expect(f.of(OLD)).toHaveLength(0);
		expect(text(f.of(NEW)[0])).toBe(`From the owner: hi ${CODEX_SUFFIX}`);
	});

	it('at start, collects what an earlier run left in closed sessions, and only its own', async () => {
		const f = folder([{ id: NEW }, { id: OLD }]);
		const typed = { id: 'q-t', clientUserMessageId: 'tui-1', input: [{ type: 'text', text: 'do it' }] };
		f.queues.set(OLD, [typed, nudge('q-o', `12 new dashboard events. Latest: x ${CODEX_SUFFIX_MANY}`)]);
		const { doorbell, timers } = bell({ cwd: '/work/agent', connectDaemon: async () => f.app });

		doorbell.start();
		expect(timers.live().map((t) => t.ms)).toEqual([0]);
		await doorbell.sweep();
		await doorbell.flush();

		expect(f.of(OLD)).toEqual([typed]);
		expect(text(f.of(NEW)[0])).toMatch(/^12 new dashboard events\./);
	});

	it('leaves a nudge alone that is waiting in the newest session, and looks again later', async () => {
		const f = folder([{ id: NEW }, { id: OLD }]);
		f.queues.set(NEW, [nudge('q-n', `hi ${CODEX_SUFFIX}`)]);
		const { doorbell, timers } = bell({ cwd: '/work/agent', connectDaemon: async () => f.app });

		await doorbell.sweep();

		expect(f.app.sent('thread/queue/delete')).toHaveLength(0);
		expect(doorbell.waiting).toBe(0);
		expect(timers.live().map((t) => t.ms)).toEqual([SWEEP_MS]);
	});

	it('stops looking once nothing waits, and never sweeps by name', async () => {
		const f = folder([{ id: NEW }]);
		const byFolder = bell({ cwd: '/work/agent', connectDaemon: async () => f.app });
		await byFolder.doorbell.sweep();
		expect(byFolder.timers.live()).toHaveLength(0);

		const byName = bell({ connectDaemon: async () => f.app });
		byName.doorbell.start();
		expect(byName.timers.live()).toHaveLength(0);
	});

	it('works without the shared app-server, and closes the private one', async () => {
		const f = folder([{ id: NEW }, { id: OLD }]);
		f.queues.set(OLD, [nudge('q-o', `hi ${CODEX_SUFFIX}`)]);
		const { doorbell } = bell({ cwd: '/work/agent', connectLocal: async () => f.app });

		await doorbell.sweep();

		expect(f.app.closed).toBe(true);
		expect(f.of(OLD)).toHaveLength(0);
		expect(text(f.of(NEW)[0])).toBe(`hi ${CODEX_SUFFIX}`);
	});

	it('orders by when a person last used a session, not by when a turn last ended', async () => {
		const f = folder([]);
		const daemon = f.app as any;
		daemon.handlers['thread/list'] = (p: any) => ({ data: p.sortKey === 'recency_at' ? [{ id: NEW }, { id: OLD }] : [{ id: OLD }, { id: NEW }] });
		const { doorbell } = bell({ cwd: '/work/agent', connectDaemon: async () => f.app });

		doorbell.ring('x');
		await doorbell.flush();
		await doorbell.sweep();

		expect(f.of(NEW)).toHaveLength(1);
		expect(f.of(OLD)).toHaveLength(0);
	});

	it('falls back to updated_at on a Codex without recency_at', async () => {
		const f = folder([]);
		(f.app as any).handlers['thread/list'] = (p: any) => {
			if (p.sortKey === 'recency_at') throw new RpcError('Invalid request: unknown variant `recency_at`', -32600);
			return { data: [{ id: NEW }] };
		};
		const { doorbell } = bell({ cwd: '/work/agent', connectDaemon: async () => f.app });

		doorbell.ring('x');
		await doorbell.flush();

		expect(f.of(NEW)).toHaveLength(1);
	});

	it('finds a session nothing was typed in yet, which the list leaves out', async () => {
		const loaded: Record<string, object> = {
			[OLD]: { id: OLD, cwd: '/work/agent', source: 'cli', recencyAt: 100 },
			[NEW]: { id: NEW, cwd: '/work/agent', source: 'cli', createdAt: 200, recencyAt: null },
			elsewhere: { id: 'elsewhere', cwd: '/work/other', source: 'cli', createdAt: 300 },
			side: { id: 'side', cwd: '/work/agent', source: 'cli', createdAt: 300, parentThreadId: null, attachedToThreadId: NEW },
			helper: { id: 'helper', cwd: '/work/agent', source: { subAgent: 'review' }, createdAt: 300 },
			gone: {}
		};
		const daemon = server('idle', {
			'thread/list': () => ({ data: [loaded[OLD]] }),
			'thread/loaded/list': () => ({ data: Object.keys(loaded) }),
			'thread/read': (p) => {
				if (p.threadId === 'gone') throw new RpcError('thread not found', -32600);
				return { thread: { ...loaded[p.threadId], status: { type: 'idle' } } };
			}
		});
		const { doorbell } = bell({ cwd: '/work/agent', connectDaemon: async () => daemon });

		doorbell.ring('x');
		await doorbell.flush();

		expect(daemon.sent('turn/start').map((p) => p.threadId)).toEqual([NEW]);
	});

	it('loses nothing when taking a nudge back gets no answer', async () => {
		const f = folder([{ id: NEW }, { id: OLD }]);
		f.queues.set(OLD, [nudge('q-o', `hi ${CODEX_SUFFIX}`)]);
		(f.app as any).handlers['thread/queue/delete'] = () => {
			f.queues.set(OLD, []);
			throw new RpcError('timed out', null, true);
		};
		const { doorbell } = bell({ cwd: '/work/agent', connectDaemon: async () => f.app });

		await doorbell.sweep();

		expect(text(f.of(NEW)[0])).toBe(`hi ${CODEX_SUFFIX}`);
	});

	it.each([
		['refused', new RpcError('no', -32000)],
		['unanswered', new RpcError('timed out', null, true)]
	])('rings once for a nudge that cannot be taken back (%s)', async (_name, problem) => {
		const f = folder([{ id: NEW }, { id: OLD }]);
		f.queues.set(OLD, [nudge('q-o', `hi ${CODEX_SUFFIX}`)]);
		const take = (f.app as any).handlers['thread/queue/delete'];
		(f.app as any).handlers['thread/queue/delete'] = () => {
			throw problem;
		};
		const { doorbell } = bell({
			cwd: '/work/agent',
			connectDaemon: async () => {
				f.app.closed = false;
				return f.app;
			}
		});

		for (let i = 0; i < 4; i++) await doorbell.sweep();
		expect(f.of(NEW).map(text)).toEqual([`hi ${CODEX_SUFFIX}`]);

		(f.app as any).handlers['thread/queue/delete'] = take;
		await doorbell.sweep();
		expect(f.of(OLD)).toHaveLength(0);
		expect(f.of(NEW).map(text)).toEqual([`hi ${CODEX_SUFFIX}`]);
	});

	it('stops ringing for a moved nudge after a few tries without an answer', async () => {
		const f = folder([{ id: NEW }, { id: OLD }]);
		f.queues.set(OLD, [nudge('q-o', `hi ${CODEX_SUFFIX}`)]);
		(f.app as any).handlers['thread/queue/add'] = () => {
			throw new RpcError('timed out', null, true);
		};
		const { doorbell } = bell({
			cwd: '/work/agent',
			connectDaemon: async () => {
				f.app.closed = false;
				return f.app;
			}
		});

		for (let i = 0; i < 6; i++) await doorbell.sweep();

		expect(f.app.sent('thread/queue/add')).toHaveLength(MOVE_TRIES);
	});

	it('keeps the connection it opened when the first one dropped mid-move', async () => {
		const first = folder([{ id: NEW }, { id: OLD }]);
		first.queues.set(OLD, [nudge('q-o', `hi ${CODEX_SUFFIX}`)]);
		const list = (first.app as any).handlers['thread/queue/list'];
		(first.app as any).handlers['thread/queue/list'] = (p: any) => {
			const found = list(p);
			first.app.closed = true;
			return found;
		};
		(first.app as any).handlers['thread/queue/delete'] = () => {
			throw new RpcError('the app-server connection is closed', null);
		};
		const second = folder([{ id: NEW }, { id: OLD }]);
		const servers = [first.app, second.app];
		const { doorbell } = bell({ cwd: '/work/agent', connectDaemon: async () => servers.shift()! });

		await doorbell.sweep();
		expect(second.of(NEW)).toHaveLength(1);
		doorbell.stop();

		expect(second.app.closed).toBe(true);
	});

	it('leaves a nudge where it is when the newest session cannot be rung', async () => {
		const f = folder([{ id: NEW }, { id: OLD }]);
		f.queues.set(OLD, [nudge('q-o', `hi ${CODEX_SUFFIX}`)]);
		(f.app as any).handlers['thread/queue/add'] = () => {
			throw new RpcError('no', -32000);
		};
		const { doorbell, timers } = bell({ cwd: '/work/agent', connectDaemon: async () => f.app });

		await doorbell.sweep();

		expect(f.of(OLD)).toHaveLength(1);
		expect(timers.live().map((t) => t.ms)).toEqual([SWEEP_MS]);
	});

	it('moves a nudge with its own words, not those of a later event', async () => {
		const f = folder([{ id: NEW }, { id: OLD }]);
		const { doorbell } = bell({ cwd: '/work/agent', connectDaemon: async () => f.app });
		doorbell.ring('event B');
		await doorbell.flush();
		f.queues.set(NEW, []);
		f.queues.set(OLD, [nudge('q-o', `event A ${CODEX_SUFFIX}`)]);

		await doorbell.sweep();

		expect(text(f.of(NEW)[0])).toBe(`event A ${CODEX_SUFFIX}`);
	});

	it('asks the installed Codex when the shared app-server is too old for the queue', async () => {
		const old = server('notLoaded', {
			'thread/queue/list': () => {
				throw new RpcError('Invalid request: unknown variant `thread/queue/list`', -32600);
			}
		});
		const f = folder([{ id: NEW }, { id: OLD }]);
		f.queues.set(OLD, [nudge('q-o', `hi ${CODEX_SUFFIX}`)]);
		(old as any).handlers['thread/list'] = () => ({ data: f.sessions });
		const { doorbell } = bell({ cwd: '/work/agent', connectDaemon: async () => old, connectLocal: async () => f.app });

		await doorbell.sweep();

		expect(f.of(OLD)).toHaveLength(0);
		expect(f.of(NEW)).toHaveLength(1);
	});

	it('gives up sweeping when no Codex here has a queue', async () => {
		const old = () =>
			server('notLoaded', {
				'thread/queue/list': () => {
					throw new RpcError('Invalid request: unknown variant `thread/queue/list`', -32600);
				}
			});
		const { doorbell, timers } = bell({ cwd: '/work/agent', connectDaemon: async () => old(), connectLocal: async () => old() });

		await doorbell.sweep();

		expect(timers.live()).toHaveLength(0);
	});

	it('keeps going when a sweep fails', async () => {
		const { doorbell, timers, logs } = bell({ cwd: '/work/agent' });

		await doorbell.sweep();

		expect(logs.some((l) => l.includes('could not check older'))).toBe(true);
		expect(timers.live().map((t) => t.ms)).toEqual([SWEEP_MS]);
	});

	it('never rings by name through codex queue', async () => {
		const runCli = vi.fn();
		const { doorbell } = bell({ cwd: '/work/agent', runCli });

		doorbell.ring('x');
		await doorbell.flush();

		expect(runCli).not.toHaveBeenCalled();
		expect(doorbell.waiting).toBe(1);
	});

	it('takes the folder as an absolute path', () => {
		expect(realFolder('/no/such/dir/')).toBe('/no/such/dir');
	});
});

describe('CLI: no app-server at all', () => {
	it('uses codex queue when the app-server cannot be reached', async () => {
		const runCli = vi.fn(async () => ({ code: 0, stderr: '' }));
		const { doorbell, routes } = bell({ runCli });

		doorbell.ring('first\n\nsecond\tline');
		await doorbell.flush();

		expect(routes).toEqual([['cli', 1]]);
		expect(runCli).toHaveBeenCalledWith(['queue', '--thread', 'example', '--message', `first second line ${CODEX_SUFFIX}`]);
	});

	it('uses codex queue when the app-server has no queue methods', async () => {
		const old = new FakeServer({ 'thread/list': () => ({ data: [{ id: THREAD_ID, name: 'example' }] }) });
		const runCli = vi.fn(async () => ({ code: 0, stderr: '' }));
		const { doorbell, routes } = bell({ connectLocal: async () => old, runCli });

		doorbell.ring('x');
		await doorbell.flush();

		expect(routes).toEqual([['cli', 1]]);
		expect(old.closed).toBe(true);
	});

	it('adds at most one nudge per gap and sends the count after it', async () => {
		let now = 1_000_000;
		const runCli = vi.fn(async () => ({ code: 0, stderr: '' }));
		const { doorbell, routes, timers } = bell({ runCli, now: () => now });

		doorbell.ring('one');
		await doorbell.flush();
		now += 1_000;
		doorbell.ring('two');
		doorbell.ring('three');
		await doorbell.flush();

		expect(runCli).toHaveBeenCalledTimes(1);
		expect(doorbell.waiting).toBe(2);
		expect(timers.live().map((t) => t.ms)).toEqual([CLI_GAP_MS - 1_000]);

		now += CLI_GAP_MS;
		await doorbell.flush();
		expect(routes).toEqual([
			['cli', 1],
			['cli', 2]
		]);
		expect(runCli).toHaveBeenLastCalledWith(queueArgs('example', 'three', 2));
	});

	it('takes "more than 100 submissions" as pending, not lost', async () => {
		const runCli = vi.fn(async () => ({
			code: 1,
			stderr: 'Error: thread/queue/add failed: queue cannot contain more than 100 submissions (code -32600)\n'
		}));
		const { doorbell, routes, timers } = bell({ runCli });

		doorbell.ring('x');
		await doorbell.flush();

		expect(routes).toEqual([['queue-full', 1]]);
		expect(doorbell.waiting).toBe(0);
		expect(timers.live()).toHaveLength(0);
	});

	it('logs a failed queue and keeps the event for a retry', async () => {
		const runCli = vi.fn(async () => ({ code: 1, stderr: 'no such session\nmore' }));
		const { doorbell, logs, timers } = bell({ runCli });

		doorbell.ring('x');
		await doorbell.flush();

		expect(logs).toContain('codex queue failed (exit 1): no such session');
		expect(doorbell.waiting).toBe(1);
		expect(timers.live().map((t) => t.ms)).toEqual([RETRY_MS[0]]);
	});

	it('logs a missing binary and keeps running', async () => {
		const runCli = vi.fn(async () => {
			throw new Error('spawn codex ENOENT');
		});
		const { doorbell, logs } = bell({ runCli });

		doorbell.ring('x');
		await doorbell.flush();

		expect(logs).toContain('codex queue failed: spawn codex ENOENT');
	});
});

describe('a Codex without queue calls', () => {
	it('is told by the words Codex really uses, and rung through codex queue', async () => {
		const old = server('notLoaded', {
			'thread/queue/list': () => {
				throw new RpcError('Invalid request: unknown variant `thread/queue/list`', -32600);
			}
		});
		const runCli = vi.fn(async () => ({ code: 0, stderr: '' }));
		const { doorbell, routes } = bell({ connectLocal: async () => old, runCli });

		doorbell.ring('x');
		await doorbell.flush();

		expect(runCli).toHaveBeenCalledTimes(1);
		expect(routes).toEqual([['cli', 1]]);
	});
});

describe('words', () => {
	it('turns a multi-line body into one line', () => {
		const args = queueArgs('example', 'first\n\nsecond\tline');

		expect(args[4]).toBe(`first second line ${CODEX_SUFFIX}`);
		expect(args[4]).not.toContain('\n');
	});

	it('counts several events', () => {
		expect(nudgeText(3, 'From the owner: hi')).toBe(`3 new dashboard events. Latest: From the owner: hi ${CODEX_SUFFIX_MANY}`);
	});
});

/** The doorbell behind the real bridge: dashboard frames in, one nudge out. */
function stream(frames: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream({
		start(controller) {
			for (const frame of frames) controller.enqueue(encoder.encode(frame));
			controller.close();
		}
	});
}

const work = (counts: Record<string, number>) =>
	`event: work\ndata: ${JSON.stringify({
		type: 'work',
		unread_messages: 0,
		open_tasks: 0,
		pending_approvals: 0,
		at: new Date().toISOString(),
		...counts
	})}\n\n`;

describe('runDoorbell', () => {
	it('rings the session for what the dashboard sends', async () => {
		const daemon = server('idle');
		const abort = new AbortController();

		await runDoorbell({
			baseUrl: 'https://dash.test',
			token: 'a-token',
			thread: 'example',
			connectDaemon: async () => daemon,
			connectLocal: async () => {
				throw new Error('unused');
			},
			log: () => {},
			burstMs: 0,
			fetch: vi.fn().mockResolvedValue(new Response(stream([work({}), work({ open_tasks: 2 })]), { status: 200 })) as unknown as typeof globalThis.fetch,
			sleep: async () => abort.abort(),
			signal: abort.signal
		});

		const sent = daemon.sent('turn/start');
		expect(sent).toHaveLength(1);
		expect(text(sent[0])).toBe(`Waiting for you on the dashboard: 2 open tasks. ${CODEX_SUFFIX}`);
		expect(daemon.closed).toBe(true);
	});
});

describe('finding the connection', () => {
	const none = () => null;

	it('uses the environment', () => {
		expect(doorbellConnection({ AGENT_DASHBOARD_URL: 'https://d.test/mcp', AGENT_DASHBOARD_TOKEN: 't' }, undefined, none)).toEqual({
			url: 'https://d.test',
			token: 't'
		});
	});

	it('lets --url win and falls back to the token file', () => {
		expect(doorbellConnection({ AGENT_DASHBOARD_URL: 'https://a.test' }, 'https://b.test', () => 'filetoken\n')).toEqual({
			url: 'https://b.test',
			token: 'filetoken'
		});
	});

	it('says what is missing', () => {
		expect(doorbellConnection({}, undefined, none)).toHaveProperty('problem');
		expect(doorbellConnection({ AGENT_DASHBOARD_URL: 'https://d.test' }, undefined, none)).toHaveProperty('problem');
	});

	it('reads only the named token file when one is given', () => {
		const env = { AGENT_DASHBOARD_URL: 'https://d.test', AGENT_DASHBOARD_TOKEN: 'from-env' };
		const files: Record<string, string> = { '/t/a.token': 'token-a\n' };
		const read = (path?: string) => (path ? (files[path] ?? null) : 'default-file');

		expect(doorbellConnection(env, undefined, read, '/t/a.token')).toEqual({ url: 'https://d.test', token: 'token-a' });
		expect(doorbellConnection(env, undefined, read, '/t/missing.token')).toHaveProperty('problem');
	});

	it('refuses plain http across the internet', () => {
		expect(doorbellConnection({ AGENT_DASHBOARD_URL: 'http://d.example.com', AGENT_DASHBOARD_TOKEN: 't' }, undefined, none)).toHaveProperty('problem');
	});
});
