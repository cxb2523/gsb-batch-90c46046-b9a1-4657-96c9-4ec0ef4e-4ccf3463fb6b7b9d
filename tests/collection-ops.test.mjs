import test from 'node:test';
import assert from 'node:assert/strict';

const opsMod = await import('@/lib/mongo/collection-ops');
const { duplicateCollection, renameCollection, NamespaceLockRegistry, withNamespaceLocks } = opsMod;

const DB = 'testdb';

/**
 * In-memory stand-in for the MongoController CollectionGateway: enough of the
 * driver semantics ($out replacement, rename, createIndex incl. duplicate-key
 * failures) to exercise the orchestration without a running MongoDB.
 */
class FakeGateway {
	constructor() {
		/** @type {Map<string, { documents: any[], indexes: any[] }>} */
		this.collections = new Map();
		this.events = [];
		// Failure injections keyed by `${operation}:${collectionName}`.
		this.failures = new Map();
		// Gate that blocks copyDocuments until released, for concurrency tests.
		this.copyGate = null;
		this.enteredCopy = null;
	}

	seed(name, documents = []) {
		this.collections.set(name, {
			documents,
			indexes: [{ v: 2, key: { _id: 1 }, name: '_id_', ns: `${DB}.${name}` }],
		});
		return this;
	}

	addIndex(collectionName, index) {
		const entry = this.collections.get(collectionName);
		assert.ok(entry, `cannot add index to missing collection ${collectionName}`);
		entry.indexes.push({ v: 2, ns: `${DB}.${collectionName}`, ...index });
		return this;
	}

	failOnce(operation, collectionName, message) {
		this.failures.set(`${operation}:${collectionName}`, new Error(message));
	}

	maybeFail(operation, collectionName) {
		const key = `${operation}:${collectionName}`;
		const error = this.failures.get(key);
		if (error) {
			this.failures.delete(key);
			throw error;
		}
	}

	async collectionExists(_dbName, collectionName) {
		return this.collections.has(collectionName);
	}

	async copyDocuments(_dbName, sourceName, targetName) {
		this.events.push(`copy:${sourceName}->${targetName}`);
		if (this.enteredCopy) this.enteredCopy(targetName);
		if (this.copyGate) await this.copyGate;
		this.maybeFail('copy', targetName);
		const source = this.collections.get(sourceName);
		assert.ok(source, `source ${sourceName} vanished`);
		// $out semantics: atomically replace the target namespace.
		this.collections.set(targetName, {
			documents: structuredClone(source.documents),
			indexes: [{ v: 2, key: { _id: 1 }, name: '_id_', ns: `${DB}.${targetName}` }],
		});
	}

	async renameCollection(_dbName, collectionName, newName) {
		this.events.push(`rename:${collectionName}->${newName}`);
		this.maybeFail('rename', newName);
		const entry = this.collections.get(collectionName);
		assert.ok(entry, `rename source ${collectionName} vanished`);
		assert.ok(!this.collections.has(newName), 'target already exists');
		this.collections.delete(collectionName);
		this.collections.set(newName, entry);
	}

	async listIndexes(_dbName, collectionName) {
		const entry = this.collections.get(collectionName);
		if (!entry) throw new Error(`ns not found: ${collectionName}`);
		return structuredClone(entry.indexes);
	}

	async createIndex(_dbName, collectionName, key, options) {
		this.maybeFail('createIndex', options.name);
		const entry = this.collections.get(collectionName);
		assert.ok(entry, `createIndex target ${collectionName} vanished`);
		if (entry.indexes.some(index => index.name === options.name)) {
			throw Object.assign(
				new Error(`Index already exists with a different name: ${options.name}`),
				{
					code: 86,
				},
			);
		}
		entry.indexes.push({ v: 2, ns: `${DB}.${collectionName}`, key, ...options });
		this.events.push(`createIndex:${collectionName}:${options.name}`);
		return options.name;
	}

	async dropCollectionIfExists(_dbName, collectionName) {
		this.events.push(`drop:${collectionName}`);
		this.maybeFail('drop', collectionName);
		this.collections.delete(collectionName);
	}

	// Mirrors MongoController.getCollectionStats: a live $collStats read, which
	// the sidebar and collection header both call after the operation completes.
	collectionStats(collectionName) {
		const entry = this.collections.get(collectionName);
		if (!entry) throw new Error(`ns not found: ${collectionName}`);
		const size = entry.documents.reduce((total, doc) => total + JSON.stringify(doc).length, 0);
		return {
			count: entry.documents.length,
			size,
			avgObjSize: entry.documents.length === 0 ? 0 : Math.round(size / entry.documents.length),
		};
	}

	indexNames(collectionName) {
		return (this.collections.get(collectionName)?.indexes ?? []).map(index => index.name).sort();
	}

	userIndexSpecs(collectionName) {
		return (this.collections.get(collectionName)?.indexes ?? [])
			.filter(index => index.name !== '_id_')
			.map(index => ({ name: index.name, key: index.key }))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	documentCount(collectionName) {
		return this.collections.get(collectionName)?.documents.length ?? null;
	}
}

function makeSource(gateway, name = 'orders', documents = [{ _id: 1 }, { _id: 2 }, { _id: 3 }]) {
	gateway.seed(name, documents);
	gateway.addIndex(name, { key: { email: 1 }, name: 'email_1', unique: true });
	gateway.addIndex(name, { key: { created: -1 }, name: 'created_-1', sparse: true });
	gateway.addIndex(name, {
		key: { token: 1 },
		name: 'token_ttl',
		expireAfterSeconds: 3600,
	});
	return name;
}

test('duplicate copies documents and recreates every non-_id index with options', async () => {
	const gateway = new FakeGateway();
	const source = makeSource(gateway);

	const result = await duplicateCollection(gateway, DB, source, 'orders_copy');

	assert.deepEqual(result, { success: true, data: undefined });
	assert.equal(gateway.documentCount('orders_copy'), 3);
	assert.deepEqual(gateway.userIndexSpecs(source), gateway.userIndexSpecs('orders_copy'));

	const copied = gateway.collections.get('orders_copy');
	const ttl = copied.indexes.find(index => index.name === 'token_ttl');
	assert.equal(ttl.expireAfterSeconds, 3600);
	const email = copied.indexes.find(index => index.name === 'email_1');
	assert.equal(email.unique, true);
	assert.deepEqual(gateway.indexNames('orders_copy'), [
		'_id_',
		'created_-1',
		'email_1',
		'token_ttl',
	]);
	// Source stays untouched.
	assert.equal(gateway.documentCount(source), 3);
});

test('duplicate refuses an existing target without touching it', async () => {
	const gateway = new FakeGateway();
	const source = makeSource(gateway);
	gateway.seed('taken', [{ _id: 'keep' }]);
	const before = gateway.indexNames('taken');

	const result = await duplicateCollection(gateway, DB, source, 'taken');

	assert.equal(result.success, false);
	assert.match(result.error, /already exists/);
	assert.deepEqual(gateway.indexNames('taken'), before);
	assert.equal(gateway.documentCount('taken'), 1);
	assert.ok(!gateway.events.some(event => event.startsWith('copy:')));
	assert.ok(!gateway.events.some(event => event.startsWith('drop:')));
});

test('duplicate aggregates index rebuild failures and rolls the target back', async () => {
	const gateway = new FakeGateway();
	const source = makeSource(gateway);
	gateway.failOnce('createIndex', 'created_-1', 'boom: bad index keys');

	const result = await duplicateCollection(gateway, DB, source, 'orders_broken');

	assert.equal(result.success, false);
	assert.match(result.error, /Could not recreate all indexes/);
	assert.match(result.error, /index "created_-1": boom: bad index keys/);
	// No half-built target collection survives the failed duplicate.
	assert.equal(await gateway.collectionExists(DB, 'orders_broken'), false);
	assert.ok(gateway.events.includes('drop:orders_broken'));
	// The index that succeeded before the failure is gone with the collection.
	assert.ok(
		!gateway.events.includes('createIndex:orders_broken:created_-1'),
		'failing index must not be reported as created',
	);
	// Source remains intact.
	assert.deepEqual(gateway.userIndexSpecs(source), [
		{ name: 'created_-1', key: { created: -1 } },
		{ name: 'email_1', key: { email: 1 } },
		{ name: 'token_ttl', key: { token: 1 } },
	]);
});

test('duplicate rolls back when the $out copy itself fails', async () => {
	const gateway = new FakeGateway();
	const source = makeSource(gateway);
	gateway.failOnce('copy', 'orders_failed', 'network reset');

	const result = await duplicateCollection(gateway, DB, source, 'orders_failed');

	assert.equal(result.success, false);
	assert.match(result.error, /Could not copy documents/);
	assert.match(result.error, /network reset/);
	assert.equal(await gateway.collectionExists(DB, 'orders_failed'), false);
});

test('rename keeps indexes, documents and stats equivalent on the target', async () => {
	const gateway = new FakeGateway();
	const source = makeSource(gateway, 'renamable', [{ _id: 'a' }, { _id: 'b' }]);
	const sourceSpecs = gateway.userIndexSpecs(source);

	const result = await renameCollection(gateway, DB, source, 'renamed');

	assert.deepEqual(result, { success: true, data: undefined });
	assert.equal(await gateway.collectionExists(DB, source), false);
	assert.equal(gateway.documentCount('renamed'), 2);
	assert.deepEqual(gateway.userIndexSpecs('renamed'), sourceSpecs);
	assert.deepEqual(gateway.indexNames('renamed'), ['_id_', 'created_-1', 'email_1', 'token_ttl']);
});

test('rename refuses an existing target and leaves both namespaces alone', async () => {
	const gateway = new FakeGateway();
	const source = makeSource(gateway);
	gateway.seed('destination');

	const result = await renameCollection(gateway, DB, source, 'destination');

	assert.equal(result.success, false);
	assert.match(result.error, /already exists/);
	assert.equal(await gateway.collectionExists(DB, source), true);
	assert.equal(await gateway.collectionExists(DB, 'destination'), true);
	assert.ok(!gateway.events.some(event => event.startsWith('rename:')));
});

test('rename failure rolls back to the original name', async () => {
	const gateway = new FakeGateway();
	const source = makeSource(gateway);
	gateway.failOnce('rename', 'moved', 'rename command failed');

	const result = await renameCollection(gateway, DB, source, 'moved');

	assert.equal(result.success, false);
	assert.match(result.error, /Could not rename the collection/);
	assert.equal(await gateway.collectionExists(DB, source), true);
	assert.equal(await gateway.collectionExists(DB, 'moved'), false);
});

test('stats refreshed after rename report the new name, not a stale snapshot', async () => {
	const gateway = new FakeGateway();
	const documents = [
		{ _id: 1, v: 'one' },
		{ _id: 2, v: 'two' },
	];
	const source = makeSource(gateway, 'before', documents);
	const sourceStats = gateway.collectionStats(source);

	const result = await renameCollection(gateway, DB, source, 'after');
	assert.deepEqual(result, { success: true, data: undefined });

	// This is what the sidebar (collectSidebarDatabaseInformation) and the
	// collection header (getCollectionStats) re-fetch once the operation settles.
	const refreshed = gateway.collectionStats('after');
	assert.equal(refreshed.count, sourceStats.count);
	assert.equal(refreshed.size, sourceStats.size);
	assert.equal(refreshed.count, documents.length);
	assert.throws(() => gateway.collectionStats(source), /ns not found/);
});

test('stats refreshed after a successful duplicate match the source collection', async () => {
	const gateway = new FakeGateway();
	const source = makeSource(gateway, 'products', [
		{ _id: 1, name: 'a' },
		{ _id: 2, name: 'b' },
		{ _id: 3, name: 'c' },
		{ _id: 4, name: 'd' },
	]);

	const result = await duplicateCollection(gateway, DB, source, 'products_copy');
	assert.deepEqual(result, { success: true, data: undefined });

	const sourceStats = gateway.collectionStats(source);
	const targetStats = gateway.collectionStats('products_copy');
	assert.equal(targetStats.count, sourceStats.count);
	assert.equal(targetStats.count, 4);
	assert.equal(targetStats.size, sourceStats.size);
});

test('failed duplicate leaves no namespace for the stats refresh to pick up', async () => {
	const gateway = new FakeGateway();
	const source = makeSource(gateway);
	gateway.failOnce('createIndex', 'email_1', 'constraint violation');

	const result = await duplicateCollection(gateway, DB, source, 'ghost');
	assert.equal(result.success, false);
	assert.equal(await gateway.collectionExists(DB, 'ghost'), false);
	assert.throws(() => gateway.collectionStats('ghost'), /ns not found/);
	// The source stats stay available and accurate.
	assert.equal(gateway.collectionStats(source).count, 3);
});

test('a failed rollback is reported instead of hiding the half-built target', async () => {
	const gateway = new FakeGateway();
	const source = makeSource(gateway);
	gateway.failOnce('createIndex', 'email_1', 'constraint violation');
	gateway.failOnce('drop', 'orders_orphan', 'not authorized to drop collection');

	const result = await duplicateCollection(gateway, DB, source, 'orders_orphan');

	assert.equal(result.success, false);
	assert.match(result.error, /Could not recreate all indexes/);
	assert.match(result.error, /Cleanup also failed/);
	assert.match(result.error, /not authorized to drop collection/);
	// The target still exists and the error message names it explicitly.
	assert.equal(await gateway.collectionExists(DB, 'orders_orphan'), true);
});

test('concurrent duplicates of one collection never expose an intermediate target', async () => {
	const gateway = new FakeGateway();
	const source = makeSource(gateway);
	let resolveGate;
	gateway.copyGate = new Promise(resolve => {
		resolveGate = resolve;
	});
	const observedDuringFirst = [];
	let firstCopyInProgress = false;
	gateway.enteredCopy = target => {
		if (target === 'target_a') {
			firstCopyInProgress = true;
			// While the first $out is blocked, neither target namespace may exist.
			observedDuringFirst.push({
				targetA: gateway.collections.has('target_a'),
				targetB: gateway.collections.has('target_b'),
			});
		}
	};

	const first = withNamespaceLocks(DB, [source, 'target_a'], () =>
		duplicateCollection(gateway, DB, source, 'target_a'),
	);
	// Give the first operation a tick to acquire the lock and enter $out.
	await new Promise(resolve => setImmediate(resolve));
	const second = withNamespaceLocks(DB, [source, 'target_b'], () =>
		duplicateCollection(gateway, DB, source, 'target_b'),
	);
	// The second operation must still be queued behind the first's source lock.
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(firstCopyInProgress, true);
	assert.equal(gateway.collections.has('target_b'), false);

	resolveGate();
	const [firstResult, secondResult] = await Promise.all([first, second]);

	assert.deepEqual(firstResult, { success: true, data: undefined });
	assert.deepEqual(secondResult, { success: true, data: undefined });
	assert.ok(observedDuringFirst.length > 0);
	assert.deepEqual(observedDuringFirst[0], { targetA: false, targetB: false });
	assert.deepEqual(gateway.userIndexSpecs('target_a'), gateway.userIndexSpecs(source));
	assert.deepEqual(gateway.userIndexSpecs('target_b'), gateway.userIndexSpecs(source));
	// The second duplicate only starts copying after the first released the source lock.
	const firstCopy = gateway.events.indexOf('copy:orders->target_a');
	const secondCopy = gateway.events.indexOf('copy:orders->target_b');
	assert.ok(firstCopy !== -1 && secondCopy !== -1);
	assert.ok(firstCopy < secondCopy);
});

test('a rename followed by a duplicate of the new name serializes through the lock', async () => {
	const registry = new NamespaceLockRegistry();
	const order = [];
	const task = label =>
		registry.withLock([`${DB}.alpha`, `${DB}.beta`], async () => {
			order.push(`${label}:start`);
			await new Promise(resolve => setImmediate(resolve));
			order.push(`${label}:end`);
			return label;
		});

	const [first, second] = await Promise.all([task('rename'), task('duplicate')]);

	assert.equal(first, 'rename');
	assert.equal(second, 'duplicate');
	assert.deepEqual(order, ['rename:start', 'rename:end', 'duplicate:start', 'duplicate:end']);
});

test('unrelated namespaces are not blocked by each other', async () => {
	const registry = new NamespaceLockRegistry();
	const running = [];
	const task = (key, label) =>
		registry.withLock([key], async () => {
			running.push(label);
			await new Promise(resolve => setImmediate(resolve));
		});

	await Promise.all([task(`${DB}.one`, 'a'), task(`${DB}.two`, 'b')]);
	assert.deepEqual(running.sort(), ['a', 'b']);
});

test('lock registry rejects empty key sets', async () => {
	const registry = new NamespaceLockRegistry();
	await assert.rejects(
		() => registry.withLock([], () => Promise.resolve()),
		/at least one lock key/,
	);
});
