/**
 * Gives each test run one temporary folder and deletes it at the end. The tests make
 * thousands of small folders with tmpdir(), which follows these variables, so none of
 * them has to clean up after itself.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup() {
	const dir = mkdtempSync(join(tmpdir(), 'feed-test-'));
	for (const name of ['TMPDIR', 'TMP', 'TEMP']) process.env[name] = dir;
	return () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
