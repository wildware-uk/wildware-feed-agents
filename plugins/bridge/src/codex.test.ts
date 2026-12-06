import { describe, expect, it, vi } from 'vitest';
import { CODEX_SUFFIX, queueArgs, runDoorbell, type Run } from './codex';
import { doorbellConnection } from './cli';

/** The doorbell: the same bridge as the monitor, with `codex queue` as its mouth. */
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

async function ring(frames: string[], run: Run) {
	const logs: string[] = [];
	const abort = new AbortController();
	await runDoorbell({
		baseUrl: 'https://dash.test',
		token: 'a-token',
		thread: 'example',
		run,
		log: (m) => logs.push(m),
		fetch: vi.fn().mockResolvedValue(new Response(stream(frames), { status: 200 })) as unknown as typeof globalThis.fetch,
		sleep: async () => abort.abort(),
		signal: abort.signal
	});
	return logs;
}

describe('one notification, one codex queue', () => {
	it('runs codex queue once with the right argv', async () => {
		const run = vi.fn<Run>().mockResolvedValue({ code: 0, stderr: '' });

		await ring([work({}), work({ open_tasks: 2 })], run);

		expect(run).toHaveBeenCalledTimes(1);
		expect(run).toHaveBeenCalledWith('codex', [
			'queue',
			'--thread',
			'example',
			'--message',
			`Waiting for you on the dashboard: 2 open tasks. ${CODEX_SUFFIX}`
		]);
	});

	it('turns a multi-line body into one line', () => {
		const args = queueArgs('example', 'first\n\nsecond\tline');

		expect(args[4]).toBe(`first second line ${CODEX_SUFFIX}`);
		expect(args[4]).not.toContain('\n');
	});

	it('logs a failed queue and keeps running', async () => {
		const run = vi.fn<Run>().mockResolvedValue({ code: 1, stderr: 'no such session\nmore' });

		const logs = await ring([work({}), work({ open_tasks: 1 }), work({ open_tasks: 3 })], run);

		expect(run).toHaveBeenCalledTimes(2);
		expect(logs).toContain('codex queue failed (exit 1): no such session');
	});

	it('logs a missing binary and keeps running', async () => {
		const run = vi.fn<Run>().mockRejectedValue(new Error('spawn codex ENOENT'));

		const logs = await ring([work({}), work({ open_tasks: 1 }), work({ open_tasks: 3 })], run);

		expect(run).toHaveBeenCalledTimes(2);
		expect(logs).toContain('codex queue failed: spawn codex ENOENT');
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

	it('refuses plain http across the internet', () => {
		expect(doorbellConnection({ AGENT_DASHBOARD_URL: 'http://d.example.com', AGENT_DASHBOARD_TOKEN: 't' }, undefined, none)).toHaveProperty('problem');
	});
});
