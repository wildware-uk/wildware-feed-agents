import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installDoorbell, launchdPlist, serviceName, systemdUnit, type DoorbellService } from './codex-install';

const service: DoorbellService = {
	thread: 'my session',
	url: 'https://dash.example',
	node: '/usr/bin/node',
	script: '/opt/feed/bin/feed.mjs',
	path: '/usr/local/bin:/usr/bin'
};

describe('service files', () => {
	it('names the service after the session', () => {
		expect(serviceName('My Session!')).toBe('wildware-feed-doorbell-my-session');
		expect(serviceName('???')).toBe('wildware-feed-doorbell');
	});

	it('writes a systemd unit that restarts and holds no token', () => {
		const unit = systemdUnit({ ...service, remote: 'unix://' });

		expect(unit).toContain(
			'ExecStart="/usr/bin/node" "/opt/feed/bin/feed.mjs" "codex" "--thread" "my session" "--url" "https://dash.example" "--remote" "unix://"'
		);
		expect(unit).toContain('Restart=always');
		expect(unit).toContain('Environment="PATH=/usr/local/bin:/usr/bin"');
		expect(unit).toContain('WantedBy=default.target');
		expect(unit).not.toMatch(/TOKEN/);
	});

	it('keeps $ and % literal in systemd', () => {
		expect(systemdUnit({ ...service, thread: 'a$b%c"d' })).toContain('"a$$b%%c\\"d"');
	});

	it('writes a launchd agent that keeps running', () => {
		const plist = launchdPlist({ ...service, thread: 'a<b' }, '/var/log/x.log');

		expect(plist).toContain('<string>a&lt;b</string>');
		expect(plist).toContain('<key>KeepAlive</key>\n\t<true/>');
		expect(plist).toContain('<string>/opt/feed/bin/feed.mjs</string>');
	});
});

describe('installDoorbell', () => {
	let dir: string;
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it('writes the unit and saves an environment-only token where the doorbell reads it', () => {
		dir = mkdtempSync(join(tmpdir(), 'doorbell-'));
		const config = join(dir, '.config');

		const done = installDoorbell(service, { platform: 'linux', home: dir, configHome: config, envToken: 'tok\n' });

		expect(done.file).toBe(join(config, 'systemd', 'user', 'wildware-feed-doorbell-my-session.service'));
		expect(readFileSync(done.file, 'utf8')).toBe(systemdUnit(service));
		expect(done.savedToken).toBe(join(config, 'wildware-feed', 'token'));
		expect(readFileSync(done.savedToken!, 'utf8')).toBe('tok\n');
		expect(statSync(done.savedToken!).mode & 0o777).toBe(0o600);
		expect(done.next).toContain('systemctl --user daemon-reload');
	});

	it('leaves an existing token file alone', () => {
		dir = mkdtempSync(join(tmpdir(), 'doorbell-'));
		const config = join(dir, '.config');
		mkdirSync(join(config, 'wildware-feed'), { recursive: true });
		writeFileSync(join(config, 'wildware-feed', 'token'), 'old\n');

		const done = installDoorbell(service, { platform: 'linux', home: dir, configHome: config, envToken: 'new' });

		expect(done.savedToken).toBeNull();
		expect(readFileSync(join(config, 'wildware-feed', 'token'), 'utf8')).toBe('old\n');
	});

	it('writes a launchd agent on macOS', () => {
		dir = mkdtempSync(join(tmpdir(), 'doorbell-'));

		const done = installDoorbell(service, { platform: 'darwin', home: dir, configHome: join(dir, '.config') });

		expect(done.file).toBe(join(dir, 'Library', 'LaunchAgents', 'dev.wildware.wildware-feed-doorbell-my-session.plist'));
		expect(done.next[0]).toContain('launchctl bootstrap');
	});
});
