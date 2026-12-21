import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installDoorbell, launchdPlist, serviceName, systemdUnit, tokenFileFor, type DoorbellService } from './codex-install';

const service: DoorbellService = {
	thread: 'my session',
	url: 'https://dash.example',
	node: '/usr/bin/node',
	script: '/opt/feed/bin/feed.mjs',
	tokenFile: '/cfg/wildware-feed/wildware-feed-doorbell-my-session.token',
	path: '/usr/local/bin:/usr/bin'
};

describe('service files', () => {
	it('names the service after the session', () => {
		expect(serviceName('My Session!')).toBe('wildware-feed-doorbell-my-session');
		expect(serviceName('???')).toBe('wildware-feed-doorbell');
	});

	it('writes a systemd unit that restarts, reads its own token file and holds no token', () => {
		const unit = systemdUnit({ ...service, remote: 'unix://', configHome: '/cfg' });

		expect(unit).toContain(
			'ExecStart="/usr/bin/node" "/opt/feed/bin/feed.mjs" "codex" "--thread" "my session" "--url" "https://dash.example" ' +
				'"--token-file" "/cfg/wildware-feed/wildware-feed-doorbell-my-session.token" "--remote" "unix://"'
		);
		expect(unit).toContain('Restart=always');
		expect(unit).toContain('RestartPreventExitStatus=2');
		expect(unit).toContain('Environment="PATH=/usr/local/bin:/usr/bin"');
		expect(unit).toContain('Environment="XDG_CONFIG_HOME=/cfg"');
		expect(unit).not.toMatch(/TOKEN=/);
	});

	it('passes the folder to follow', () => {
		expect(systemdUnit({ ...service, cwd: '/work/agent' })).toContain('"--cwd" "/work/agent"');
		expect(systemdUnit(service)).not.toContain('--cwd');
		expect(() => systemdUnit({ ...service, cwd: '/a\nb' })).toThrow(/control character/);
	});

	it('leaves XDG_CONFIG_HOME out when it was not set', () => {
		expect(systemdUnit(service)).not.toContain('XDG_CONFIG_HOME');
	});

	it('keeps $ and % literal in systemd', () => {
		expect(systemdUnit({ ...service, thread: 'a$b%c"d' })).toContain('"a$$b%%c\\"d"');
	});

	it.each([
		['thread', { thread: 'evil\nExecStartPre=/bin/sh' }],
		['url', { url: 'https://d.example\r\nX=1' }],
		['PATH', { path: '/bin\n[Service]' }],
		['CODEX_HOME', { codexHome: '/c\u0007' }]
	])('refuses a control character in %s', (_name, change) => {
		expect(() => systemdUnit({ ...service, ...change })).toThrow(/control character/);
		expect(() => launchdPlist({ ...service, ...change }, '/var/log/x.log')).toThrow(/control character/);
	});

	it('writes a launchd agent that restarts after a failure', () => {
		const plist = launchdPlist({ ...service, thread: 'a<b' }, '/var/log/x.log');

		expect(plist).toContain('<string>a&lt;b</string>');
		expect(plist).toContain('<key>SuccessfulExit</key>\n\t\t<false/>');
		expect(plist).toContain('<string>--token-file</string>');
	});
});

describe('installDoorbell', () => {
	let dir: string;
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const { tokenFile: _unused, ...plain } = service;
	const setup = () => {
		dir = mkdtempSync(join(tmpdir(), 'doorbell-'));
		return { home: dir, configHome: join(dir, '.config') };
	};

	it('writes the unit and the service its own token file, and starts nothing at boot', () => {
		const where = setup();

		const done = installDoorbell(plain, { platform: 'linux', ...where, token: 'tok\n' });

		expect(done.file).toBe(join(where.configHome, 'systemd', 'user', 'wildware-feed-doorbell-my-session.service'));
		expect(done.tokenFile).toBe(tokenFileFor(where.configHome, 'my session'));
		expect(readFileSync(done.file, 'utf8')).toBe(systemdUnit({ ...plain, tokenFile: done.tokenFile }));
		expect(readFileSync(done.tokenFile, 'utf8')).toBe('tok\n');
		expect(statSync(done.tokenFile).mode & 0o777).toBe(0o600);
		expect(done.next).toEqual([
			'systemctl --user daemon-reload',
			'systemctl --user start wildware-feed-doorbell-my-session',
			'journalctl --user -u wildware-feed-doorbell-my-session -f'
		]);
		expect(done.next.join(' ')).not.toContain('enable');
		expect(done.note).toMatch(/boot/);
	});

	it('gives two agents two token files', () => {
		const where = setup();

		const a = installDoorbell({ ...plain, thread: 'agent-a' }, { platform: 'linux', ...where, token: 'token-a' });
		const b = installDoorbell({ ...plain, thread: 'agent-b' }, { platform: 'linux', ...where, token: 'token-b' });

		expect(a.tokenFile).not.toBe(b.tokenFile);
		expect(readFileSync(a.tokenFile, 'utf8')).toBe('token-a\n');
		expect(readFileSync(b.tokenFile, 'utf8')).toBe('token-b\n');
	});

	it('replaces a rotated token when run again', () => {
		const where = setup();

		installDoorbell(plain, { platform: 'linux', ...where, token: 'old' });
		const done = installDoorbell(plain, { platform: 'linux', ...where, token: 'new' });

		expect(readFileSync(done.tokenFile, 'utf8')).toBe('new\n');
	});

	it('refuses to replace a different service file with the same name unless forced', () => {
		const where = setup();
		const first = installDoorbell({ ...plain, thread: 'My Agent' }, { platform: 'linux', ...where, token: 'first' });

		expect(() => installDoorbell({ ...plain, thread: 'my agent' }, { platform: 'linux', ...where, token: 'second' })).toThrow(/--force/);
		expect(readFileSync(first.tokenFile, 'utf8')).toBe('first\n');

		installDoorbell({ ...plain, thread: 'my agent' }, { platform: 'linux', ...where, token: 'second', force: true });
		expect(readFileSync(first.file, 'utf8')).toContain('"my agent"');
	});

	it('refuses an empty token', () => {
		const where = setup();
		expect(() => installDoorbell(plain, { platform: 'linux', ...where, token: ' \n' })).toThrow(/token/);
	});

	it('writes a launchd agent on macOS outside LaunchAgents, so nothing starts it at login', () => {
		const where = setup();

		const done = installDoorbell(plain, { platform: 'darwin', ...where, token: 't' });

		expect(done.file).toBe(join(where.configHome, 'wildware-feed', 'dev.wildware.wildware-feed-doorbell-my-session.plist'));
		expect(done.file).not.toContain('LaunchAgents');
		expect(done.next[0]).toContain('launchctl bootstrap');
		expect(done.note).toMatch(/login/);
	});

	it('leaves an identical file alone without --force', () => {
		const where = setup();
		const done = installDoorbell(plain, { platform: 'linux', ...where, token: 't' });
		writeFileSync(done.file, readFileSync(done.file, 'utf8'));

		expect(() => installDoorbell(plain, { platform: 'linux', ...where, token: 't' })).not.toThrow();
	});
});
