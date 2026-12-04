import test from 'node:test';
import assert from 'node:assert/strict';

const { audit } = await import('@/lib/mongo/audit');

function withCapturedLogs(run) {
	const originalLog = console.log;
	const lines = [];
	console.log = (...args) => lines.push(args.join(' '));
	return Promise.resolve(run())
		.catch(error => {
			console.log = originalLog;
			throw error;
		})
		.then(result => {
			console.log = originalLog;
			return { lines, result };
		});
}

test('audit records successful collection operations', async () => {
	const originalEnv = { ...process.env };
	process.env.MONGONAUT_AUDIT_LOG = 'true';
	try {
		const { lines } = await withCapturedLogs(() => {
			audit({
				action: 'collection.duplicate',
				actor: 'auth-disabled',
				outcome: 'success',
				database: 'shop',
				collection: 'orders',
				target: 'orders_copy',
			});
			audit({
				action: 'collection.rename',
				actor: 'auth-disabled',
				outcome: 'success',
				database: 'shop',
				collection: 'orders',
				target: 'orders_archived',
			});
		});

		assert.equal(lines.length, 2);
		const duplicate = JSON.parse(lines[0].replace('[mongonaut:audit] ', ''));
		assert.equal(duplicate.action, 'collection.duplicate');
		assert.equal(duplicate.outcome, 'success');
		assert.equal(duplicate.database, 'shop');
		assert.equal(duplicate.collection, 'orders');
		assert.equal(duplicate.target, 'orders_copy');
		assert.equal(typeof duplicate.ts, 'string');

		const rename = JSON.parse(lines[1].replace('[mongonaut:audit] ', ''));
		assert.equal(rename.action, 'collection.rename');
		assert.equal(rename.outcome, 'success');
		assert.equal(rename.target, 'orders_archived');
	} finally {
		process.env = originalEnv;
	}
});

test('audit records failures with the underlying reason', async () => {
	const originalEnv = { ...process.env };
	process.env.MONGONAUT_AUDIT_LOG = 'true';
	try {
		const { lines } = await withCapturedLogs(() => {
			audit({
				action: 'collection.duplicate',
				actor: 'auth-disabled',
				outcome: 'error',
				database: 'shop',
				collection: 'orders',
				target: 'orders_copy',
				detail:
					'Could not recreate all indexes on "orders_copy": index "email_1": constraint violation',
			});
			audit({
				action: 'collection.rename',
				actor: 'auth-disabled',
				outcome: 'denied',
				database: 'shop',
				collection: 'orders',
				target: 'orders_copy',
				detail: 'Access denied',
			});
		});

		const failure = JSON.parse(lines[0].replace('[mongonaut:audit] ', ''));
		assert.equal(failure.outcome, 'error');
		assert.match(failure.detail, /Could not recreate all indexes/);
		assert.match(failure.detail, /email_1/);

		const denied = JSON.parse(lines[1].replace('[mongonaut:audit] ', ''));
		assert.equal(denied.outcome, 'denied');
		assert.equal(denied.detail, 'Access denied');
	} finally {
		process.env = originalEnv;
	}
});

test('audit stays silent when the audit log is disabled', async () => {
	const originalEnv = { ...process.env };
	process.env.MONGONAUT_AUDIT_LOG = 'false';
	try {
		const { lines } = await withCapturedLogs(() => {
			audit({
				action: 'collection.duplicate',
				actor: 'auth-disabled',
				outcome: 'success',
				database: 'shop',
				collection: 'orders',
			});
		});
		assert.deepEqual(lines, []);
	} finally {
		process.env = originalEnv;
	}
});
