/**
 * A small client for the **Codex app-server**, the JSON-RPC server behind every Codex session.
 *
 * Two ways in:
 *
 * - **A socket** (`unix://PATH` or `ws://host:port`). The shared background server, the daemon,
 *   listens on `$CODEX_HOME/app-server-control/app-server-control.sock` and speaks WebSocket over
 *   it. A Codex window started while the daemon runs (or with `--remote unix://`) lives in that
 *   server, so a client there can put text straight into its running turn.
 * - **stdio**: `codex app-server` as a child process, one JSON message per line. This starts a
 *   private server; it sees the same saved sessions and queue, but not a window's live turn.
 *
 * Node 20 has no WebSocket client, and Node 22's cannot dial a unix socket, so this file carries
 * the few lines of RFC 6455 a client needs: the upgrade, masked text frames out, text,
 * continuation, ping and close frames in.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createConnection, type Socket } from 'node:net';

/** How long one request may take before it is given up on. */
export const CALL_TIMEOUT_MS = 10_000;

/** A JSON-RPC error from the server, with its code kept so callers can tell kinds apart. */
export class RpcError extends Error {
	constructor(
		message: string,
		readonly code: number | null,
		/**
		 * The request went out but no answer came (a timeout, or the line dropped). The server may
		 * or may not have acted on it, so a caller must not simply send it again elsewhere.
		 */
		readonly unanswered = false
	) {
		super(message);
		this.name = 'RpcError';
	}
}

/** An open connection to an app-server, already initialized. */
export interface AppServer {
	call(method: string, params: unknown): Promise<any>;
	close(): void;
	readonly closed: boolean;
}

/** Where the shared daemon listens, for a given CODEX_HOME. */
export function daemonSocketPath(env: NodeJS.ProcessEnv = process.env): string {
	const home = env.CODEX_HOME?.trim() || join(homedir(), '.codex');
	return join(home, 'app-server-control', 'app-server-control.sock');
}

export type Endpoint = { kind: 'unix'; path: string } | { kind: 'tcp'; host: string; port: number };

/** Read `unix://`, `unix://PATH` or `ws://host:port`, the forms `codex --remote` takes. */
export function parseEndpoint(address: string, env: NodeJS.ProcessEnv = process.env): Endpoint | null {
	const value = address.trim();
	if (value === 'unix://' || value === 'unix:') return { kind: 'unix', path: daemonSocketPath(env) };
	if (value.startsWith('unix://')) return { kind: 'unix', path: value.slice('unix://'.length) };
	const ws = /^ws:\/\/(\[[^\]]+\]|[^:/]+):(\d+)\/?$/.exec(value);
	if (ws) return { kind: 'tcp', host: ws[1].replace(/^\[|\]$/g, ''), port: Number(ws[2]) };
	return null;
}

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

/**
 * The JSON-RPC half, shared by both transports: numbering, matching replies, timeouts, and
 * failing everything still waiting when the line goes down.
 */
class Rpc implements AppServer {
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	closed = false;

	constructor(
		private readonly write: (text: string) => void,
		private readonly hangUp: () => void,
		private readonly timeoutMs: number
	) {}

	call(method: string, params: unknown): Promise<any> {
		if (this.closed) return Promise.reject(new RpcError('the app-server connection is closed', null));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new RpcError(`${method} timed out after ${this.timeoutMs}ms`, null, true));
				// A server that stops answering is not trusted again: the caller reconnects.
				this.close();
			}, this.timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.write(JSON.stringify({ id, method, params }));
		});
	}

	notify(method: string, params?: unknown) {
		if (!this.closed) this.write(JSON.stringify(params === undefined ? { method } : { method, params }));
	}

	/**
	 * One message in. Replies settle their call; notifications and server requests are ignored.
	 *
	 * Ignoring requests is safe: `turn/start` does not subscribe this connection to the session,
	 * so approval requests go to the Codex window attached to it (checked on Codex 0.177). Answering
	 * one here with an error could read as "declined", so none is answered.
	 */
	receive(text: string) {
		let message: any;
		try {
			message = JSON.parse(text);
		} catch {
			return;
		}
		if (typeof message?.id !== 'number' || message.method !== undefined) return;
		const waiting = this.pending.get(message.id);
		if (!waiting) return;
		this.pending.delete(message.id);
		clearTimeout(waiting.timer);
		if (message.error) {
			waiting.reject(new RpcError(String(message.error.message ?? 'app-server error'), typeof message.error.code === 'number' ? message.error.code : null));
		} else {
			waiting.resolve(message.result);
		}
	}

	shut(reason: string) {
		if (this.closed) return;
		this.closed = true;
		for (const [, waiting] of this.pending) {
			clearTimeout(waiting.timer);
			waiting.reject(new RpcError(reason, null, true));
		}
		this.pending.clear();
	}

	close() {
		this.shut('the app-server connection was closed');
		this.hangUp();
	}

	async initialize(name: string, version: string) {
		await this.call('initialize', {
			clientInfo: { name, title: null, version },
			// The queue methods are marked experimental, so this client asks for them.
			capabilities: { experimentalApi: true, requestAttestation: false }
		});
		this.notify('initialized');
	}
}

export type ConnectOptions = { clientName?: string; clientVersion?: string; timeoutMs?: number };

/** Encode one client frame: always masked, as RFC 6455 requires of clients. */
export function encodeFrame(opcode: number, payload: Buffer): Buffer {
	const mask = randomBytes(4);
	const length = payload.length;
	let head: Buffer;
	if (length < 126) {
		head = Buffer.from([0x80 | opcode, 0x80 | length]);
	} else if (length < 65_536) {
		head = Buffer.alloc(4);
		head[0] = 0x80 | opcode;
		head[1] = 0x80 | 126;
		head.writeUInt16BE(length, 2);
	} else {
		head = Buffer.alloc(10);
		head[0] = 0x80 | opcode;
		head[1] = 0x80 | 127;
		head.writeBigUInt64BE(BigInt(length), 2);
	}
	const body = Buffer.from(payload);
	for (let i = 0; i < length; i++) body[i] ^= mask[i & 3];
	return Buffer.concat([head, mask, body]);
}

/**
 * Reads server frames out of a growing buffer. Returns what it could decode and the bytes left
 * over. Server frames are unmasked; a masked one is decoded anyway rather than dropped.
 */
export function decodeFrames(buffer: Buffer): { frames: { fin: boolean; opcode: number; payload: Buffer }[]; rest: Buffer } {
	const frames: { fin: boolean; opcode: number; payload: Buffer }[] = [];
	let at = 0;
	for (;;) {
		if (buffer.length - at < 2) break;
		const fin = (buffer[at] & 0x80) !== 0;
		const opcode = buffer[at] & 0x0f;
		const masked = (buffer[at + 1] & 0x80) !== 0;
		let length = buffer[at + 1] & 0x7f;
		let offset = at + 2;
		if (length === 126) {
			if (buffer.length - at < 4) break;
			length = buffer.readUInt16BE(at + 2);
			offset = at + 4;
		} else if (length === 127) {
			if (buffer.length - at < 10) break;
			length = Number(buffer.readBigUInt64BE(at + 2));
			offset = at + 10;
		}
		const maskAt = offset;
		if (masked) offset += 4;
		if (buffer.length < offset + length) break;
		const payload = Buffer.from(buffer.subarray(offset, offset + length));
		if (masked) for (let i = 0; i < length; i++) payload[i] ^= buffer[maskAt + (i & 3)];
		frames.push({ fin, opcode, payload });
		at = offset + length;
	}
	return { frames, rest: buffer.subarray(at) };
}

/** Open a WebSocket to the app-server on a unix socket or a local TCP port, and initialize it. */
export function connectSocket(endpoint: Endpoint, options: ConnectOptions = {}): Promise<AppServer> {
	const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
	return new Promise((resolve, reject) => {
		const socket: Socket = endpoint.kind === 'unix' ? createConnection(endpoint.path) : createConnection(endpoint.port, endpoint.host);
		let upgraded = false;
		let buffer = Buffer.alloc(0);
		let message: Buffer[] = [];
		const rpc = new Rpc(
			(text) => socket.write(encodeFrame(0x1, Buffer.from(text))),
			() => socket.destroy(),
			timeoutMs
		);
		const fail = (error: Error) => {
			rpc.shut(error.message);
			socket.destroy();
			reject(error);
		};
		const handshakeTimer = setTimeout(() => fail(new Error('the app-server did not answer the upgrade')), timeoutMs);

		socket.on('error', (error) => (upgraded ? rpc.shut(error.message) : fail(error)));
		socket.on('close', () => rpc.shut('the app-server closed the connection'));
		socket.on('connect', () => {
			socket.write(
				[
					'GET / HTTP/1.1',
					`Host: ${endpoint.kind === 'tcp' ? `${endpoint.host}:${endpoint.port}` : 'localhost'}`,
					'Upgrade: websocket',
					'Connection: Upgrade',
					`Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
					'Sec-WebSocket-Version: 13',
					'',
					''
				].join('\r\n')
			);
		});
		socket.on('data', (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			if (!upgraded) {
				const end = buffer.indexOf('\r\n\r\n');
				if (end < 0) return;
				const status = buffer.subarray(0, buffer.indexOf('\r\n')).toString();
				if (!/^HTTP\/1\.1 101/.test(status)) return fail(new Error(`the app-server refused the upgrade: ${status}`));
				upgraded = true;
				clearTimeout(handshakeTimer);
				buffer = buffer.subarray(end + 4);
				rpc
					.initialize(options.clientName ?? 'wildware-feed-doorbell', options.clientVersion ?? '1')
					.then(() => resolve(rpc), fail);
			}
			const { frames, rest } = decodeFrames(buffer);
			buffer = rest;
			for (const frame of frames) {
				if (frame.opcode === 0x9) socket.write(encodeFrame(0xa, frame.payload));
				else if (frame.opcode === 0x8) {
					rpc.shut('the app-server closed the connection');
					socket.end();
				} else if (frame.opcode === 0x1 || frame.opcode === 0x0) {
					message.push(frame.payload);
					if (frame.fin) {
						const text = Buffer.concat(message).toString('utf8');
						message = [];
						rpc.receive(text);
					}
				}
			}
		});
	});
}

/** Start `codex app-server` on stdio, a private server for this one connection, and initialize it. */
export function spawnStdio(codex: string, options: ConnectOptions = {}): Promise<AppServer> {
	const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
	return new Promise((resolve, reject) => {
		const child = spawn(codex, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
		let rest = '';
		const rpc = new Rpc(
			(text) => child.stdin.write(`${text}\n`),
			() => {
				child.stdin.end();
				child.kill();
			},
			timeoutMs
		);
		child.on('error', (error) => {
			rpc.shut(error.message);
			reject(error);
		});
		child.on('exit', () => rpc.shut('codex app-server exited'));
		child.stdin.on('error', () => rpc.shut('codex app-server closed its input'));
		child.stdout.on('data', (chunk: Buffer) => {
			rest += chunk.toString('utf8');
			let newline: number;
			while ((newline = rest.indexOf('\n')) >= 0) {
				const line = rest.slice(0, newline);
				rest = rest.slice(newline + 1);
				if (line.trim()) rpc.receive(line);
			}
		});
		rpc.initialize(options.clientName ?? 'wildware-feed-doorbell', options.clientVersion ?? '1').then(
			() => resolve(rpc),
			(error) => {
				rpc.close();
				reject(error);
			}
		);
	});
}
