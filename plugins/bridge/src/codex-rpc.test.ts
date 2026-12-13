import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { connectSocket, daemonSocketPath, decodeFrames, encodeFrame, parseEndpoint, RpcError } from './codex-rpc';

/** An unmasked server frame. */
function serverFrame(opcode: number, payload: Buffer, fin = true): Buffer {
	const head = payload.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, payload.length]) : Buffer.alloc(4);
	if (payload.length >= 126) {
		head[0] = (fin ? 0x80 : 0) | opcode;
		head[1] = 126;
		head.writeUInt16BE(payload.length, 2);
	}
	return Buffer.concat([head, payload]);
}

describe('frames', () => {
	it('masks what it sends and reads it back', () => {
		const text = Buffer.from('{"id":1}');
		const frame = encodeFrame(0x1, text);

		expect(frame[1] & 0x80).toBe(0x80);
		expect(frame.includes(text)).toBe(false);
		const { frames, rest } = decodeFrames(frame);
		expect(frames).toEqual([{ fin: true, opcode: 1, payload: text }]);
		expect(rest.length).toBe(0);
	});

	it('handles long frames and frames split across reads', () => {
		const big = Buffer.alloc(70_000, 'a');
		const two = Buffer.concat([serverFrame(0x1, Buffer.alloc(300, 'b')), encodeFrame(0x1, big)]);

		const first = decodeFrames(two.subarray(0, 1000));
		expect(first.frames.map((f) => f.payload.length)).toEqual([300]);
		const second = decodeFrames(Buffer.concat([first.rest, two.subarray(1000)]));
		expect(second.frames.map((f) => f.payload.length)).toEqual([70_000]);
	});
});

describe('addresses', () => {
	it('reads the forms codex --remote takes', () => {
		const env = { CODEX_HOME: '/x/.codex' };
		expect(daemonSocketPath(env)).toBe('/x/.codex/app-server-control/app-server-control.sock');
		expect(parseEndpoint('unix://', env)).toEqual({ kind: 'unix', path: '/x/.codex/app-server-control/app-server-control.sock' });
		expect(parseEndpoint('unix:///run/a.sock', env)).toEqual({ kind: 'unix', path: '/run/a.sock' });
		expect(parseEndpoint('ws://127.0.0.1:4500', env)).toEqual({ kind: 'tcp', host: '127.0.0.1', port: 4500 });
		expect(parseEndpoint('http://x', env)).toBeNull();
	});
});

describe('connectSocket', () => {
	let dir: string;
	let server: Server;
	const sockets: Socket[] = [];

	afterEach(async () => {
		for (const s of sockets) s.destroy();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	});

	/** A pretend app-server: upgrades, answers by method, pings once, and splits one reply. */
	async function fakeAppServer(answer: (method: string, params: any) => unknown) {
		dir = mkdtempSync(join(tmpdir(), 'rpc-'));
		const path = join(dir, 's.sock');
		const seen: string[] = [];
		server = createServer((socket) => {
			sockets.push(socket);
			let buffer = Buffer.alloc(0);
			let upgraded = false;
			socket.on('data', (chunk) => {
				buffer = Buffer.concat([buffer, chunk]);
				if (!upgraded) {
					const end = buffer.indexOf('\r\n\r\n');
					if (end < 0) return;
					upgraded = true;
					buffer = buffer.subarray(end + 4);
					socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
					socket.write(serverFrame(0x9, Buffer.from('hi')));
				}
				const { frames, rest } = decodeFrames(buffer);
				buffer = rest;
				for (const frame of frames) {
					if (frame.opcode !== 0x1) {
						seen.push(`opcode ${frame.opcode}`);
						continue;
					}
					const message = JSON.parse(frame.payload.toString());
					seen.push(message.method);
					if (message.id === undefined) continue;
					socket.write(serverFrame(0x1, Buffer.from(JSON.stringify({ method: 'some/notification', params: {} }))));
					const result = answer(message.method, message.params);
					if (result instanceof Promise) continue; // never answers
					const reply = Buffer.from(
						JSON.stringify(result instanceof Error ? { id: message.id, error: { code: -32600, message: result.message } } : { id: message.id, result })
					);
					// A reply in two pieces, as a server may send it.
					socket.write(serverFrame(0x1, reply.subarray(0, 5), false));
					socket.write(serverFrame(0x0, reply.subarray(5)));
				}
			});
		});
		await new Promise<void>((resolve) => server.listen(path, resolve));
		return { path, seen };
	}

	it('upgrades, initializes, answers calls and pongs pings', async () => {
		const { path, seen } = await fakeAppServer((method) => (method === 'initialize' ? {} : { ok: method }));

		const app = await connectSocket({ kind: 'unix', path }, { timeoutMs: 2_000 });
		expect(await app.call('thread/read', { threadId: 'x' })).toEqual({ ok: 'thread/read' });
		app.close();

		expect(seen.filter((m) => !m.startsWith('opcode'))).toEqual(['initialize', 'initialized', 'thread/read']);
		expect(seen).toContain('opcode 10'); // the pong
		expect(app.closed).toBe(true);
	});

	it('turns an error reply into an RpcError with its code', async () => {
		const { path } = await fakeAppServer((method) => (method === 'initialize' ? {} : new Error('queue cannot contain more than 100 submissions')));

		const app = await connectSocket({ kind: 'unix', path }, { timeoutMs: 2_000 });
		const error = await app.call('thread/queue/add', {}).catch((e) => e);
		app.close();

		expect(error).toBeInstanceOf(RpcError);
		expect(error.code).toBe(-32600);
	});

	it('closes the connection when a call gets no answer', async () => {
		const { path } = await fakeAppServer((method) => (method === 'initialize' ? {} : new Promise(() => {})));

		const app = await connectSocket({ kind: 'unix', path }, { timeoutMs: 300 });
		const error = await app.call('turn/start', {}).catch((e) => e);

		expect(error).toBeInstanceOf(RpcError);
		expect(error.unanswered).toBe(true);
		expect(app.closed).toBe(true);
	});

	it('notices when the server goes away', async () => {
		const { path } = await fakeAppServer(() => ({}));

		const app = await connectSocket({ kind: 'unix', path }, { timeoutMs: 2_000 });
		for (const s of sockets) s.destroy();
		await expect.poll(() => app.closed).toBe(true);
		await expect(app.call('thread/read', {})).rejects.toThrow(/closed/);
	});

	it('fails fast when nothing listens', async () => {
		dir = mkdtempSync(join(tmpdir(), 'rpc-'));
		server = createServer();
		await new Promise<void>((resolve) => server.listen(join(dir, 'other.sock'), resolve));

		await expect(connectSocket({ kind: 'unix', path: join(dir, 'missing.sock') }, { timeoutMs: 2_000 })).rejects.toThrow(/ENOENT/);
	});
});
