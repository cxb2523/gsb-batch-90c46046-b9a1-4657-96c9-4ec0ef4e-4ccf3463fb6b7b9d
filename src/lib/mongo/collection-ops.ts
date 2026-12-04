import type { Document } from 'mongodb';

export type OperationOutcome<T = undefined> =
	{ success: true; data: T } | { success: false; error: string };

export interface ReplicatedIndex {
	name: string;
	key: Document;
	options: Document;
}

/**
 * The subset of collection operations the copy/rename orchestration needs.
 * MongoController implements this against the driver; tests provide an in-memory fake.
 */
export interface CollectionGateway {
	collectionExists(dbName: string, collectionName: string): Promise<boolean>;
	copyDocuments(dbName: string, sourceName: string, targetName: string): Promise<void>;
	renameCollection(dbName: string, collectionName: string, newName: string): Promise<void>;
	listIndexes(dbName: string, collectionName: string): Promise<Document[]>;
	createIndex(
		dbName: string,
		collectionName: string,
		key: Document,
		options: Document,
	): Promise<string>;
	dropCollectionIfExists(dbName: string, collectionName: string): Promise<void>;
}

function failureMessage(error: unknown, fallback: string): string {
	return error instanceof Error && error.message ? error.message : fallback;
}

// Fields MongoDB manages itself. Everything else on the index document is a user
// supplied createIndex option and has to be replayed on the target collection.
const INDEX_META_FIELDS = new Set(['v', 'ns']);

function toReplicatedIndex(index: Document): ReplicatedIndex | null {
	const name = index.name;
	const key = index.key;
	if (typeof name !== 'string' || !key || typeof key !== 'object') return null;
	const options: Document = {};
	for (const [optionName, value] of Object.entries(index)) {
		if (optionName === 'key' || optionName === 'name' || INDEX_META_FIELDS.has(optionName)) {
			continue;
		}
		options[optionName] = value;
	}
	return { name, key: key as Document, options };
}

function userIndexes(indexes: Document[]): ReplicatedIndex[] {
	return indexes
		.filter(index => index.name !== '_id_')
		.map(toReplicatedIndex)
		.filter((index): index is ReplicatedIndex => index !== null);
}

function indexSignature(index: ReplicatedIndex): string {
	return `${index.name}:${JSON.stringify(index.key)}`;
}

function describeIndexFailures(failures: { name: string; reason: string }[]): string {
	return failures.map(failure => `index "${failure.name}": ${failure.reason}`).join('; ');
}

async function dropCreatedTarget(
	gateway: CollectionGateway,
	dbName: string,
	targetName: string,
	reason: string,
): Promise<string> {
	try {
		await gateway.dropCollectionIfExists(dbName, targetName);
		return reason;
	} catch (cleanupError) {
		return `${reason}. Cleanup also failed, so "${targetName}" may still exist: ${failureMessage(
			cleanupError,
			'unknown cleanup error',
		)}`;
	}
}

/**
 * Copies a collection through $out and then replays every non-_id index.
 * Any index failure aborts the operation, rolls the target collection back and
 * surfaces every failure reason instead of warning and continuing.
 */
export async function duplicateCollection(
	gateway: CollectionGateway,
	dbName: string,
	sourceName: string,
	targetName: string,
): Promise<OperationOutcome> {
	try {
		if (await gateway.collectionExists(dbName, targetName)) {
			return {
				success: false,
				error: `A collection named "${targetName}" already exists. Duplicating would overwrite it.`,
			};
		}

		const sourceIndexes = userIndexes(await gateway.listIndexes(dbName, sourceName));

		try {
			await gateway.copyDocuments(dbName, sourceName, targetName);
		} catch (error) {
			const reason = `Could not copy documents into "${targetName}": ${failureMessage(
				error,
				'unknown copy error',
			)}`;
			return {
				success: false,
				error: await dropCreatedTarget(gateway, dbName, targetName, reason),
			};
		}

		const failures: { name: string; reason: string }[] = [];
		for (const index of sourceIndexes) {
			try {
				await gateway.createIndex(dbName, targetName, index.key, {
					name: index.name,
					...index.options,
				});
			} catch (error) {
				failures.push({ name: index.name, reason: failureMessage(error, 'unknown index error') });
			}
		}

		if (failures.length > 0) {
			const reason = `Could not recreate all indexes on "${targetName}": ${describeIndexFailures(failures)}`;
			return {
				success: false,
				error: await dropCreatedTarget(gateway, dbName, targetName, reason),
			};
		}

		const verify = await verifyTargetIndexes(gateway, dbName, targetName, sourceIndexes);
		if (!verify.success) {
			return {
				success: false,
				error: await dropCreatedTarget(gateway, dbName, targetName, verify.error),
			};
		}

		return { success: true, data: undefined };
	} catch (error) {
		return {
			success: false,
			error: failureMessage(error, 'Could not duplicate the collection'),
		};
	}
}

/**
 * Renames a collection server-side (the database moves the indexes atomically)
 * and then verifies the target carries the same non-_id index definitions.
 */
export async function renameCollection(
	gateway: CollectionGateway,
	dbName: string,
	collectionName: string,
	newName: string,
): Promise<OperationOutcome> {
	try {
		if (await gateway.collectionExists(dbName, newName)) {
			return { success: false, error: `A collection named "${newName}" already exists` };
		}

		// Snapshot before the rename: afterwards the source namespace is gone.
		const sourceIndexes = userIndexes(await gateway.listIndexes(dbName, collectionName));

		try {
			await gateway.renameCollection(dbName, collectionName, newName);
		} catch (error) {
			return {
				success: false,
				error: `Could not rename the collection: ${failureMessage(error, 'unknown rename error')}`,
			};
		}

		const verify = await verifyTargetIndexes(gateway, dbName, newName, sourceIndexes);
		if (!verify.success) {
			// Best effort rollback so a failed rename never leaves the data under an
			// unexpected name. The source name is free because the rename succeeded.
			try {
				await gateway.renameCollection(dbName, newName, collectionName);
			} catch (rollbackError) {
				return {
					success: false,
					error: `${verify.error}. Rollback also failed: ${failureMessage(
						rollbackError,
						'unknown rollback error',
					)}`,
				};
			}
			return { success: false, error: verify.error };
		}

		return { success: true, data: undefined };
	} catch (error) {
		return {
			success: false,
			error: failureMessage(error, 'Could not rename the collection'),
		};
	}
}

async function verifyTargetIndexes(
	gateway: CollectionGateway,
	dbName: string,
	targetName: string,
	expectedIndexes: ReplicatedIndex[],
): Promise<OperationOutcome> {
	try {
		const expected = new Map(expectedIndexes.map(index => [indexSignature(index), index]));
		const actual = userIndexes(await gateway.listIndexes(dbName, targetName));

		const missing: string[] = [];
		for (const signature of expected.keys()) {
			if (!actual.some(index => indexSignature(index) === signature)) {
				missing.push(signature);
			}
		}
		const unexpected = actual.map(indexSignature).filter(signature => !expected.has(signature));

		const problems: string[] = [];
		if (missing.length > 0) problems.push(`missing indexes: ${missing.join(', ')}`);
		if (unexpected.length > 0) problems.push(`unexpected indexes: ${unexpected.join(', ')}`);
		if (problems.length > 0) {
			return {
				success: false,
				error: `Indexes of "${targetName}" do not match the source collection (${problems.join('; ')})`,
			};
		}
		return { success: true, data: undefined };
	} catch (error) {
		return {
			success: false,
			error: `Could not verify indexes of "${targetName}": ${failureMessage(
				error,
				'unknown verification error',
			)}`,
		};
	}
}

/**
 * Serializes copy/rename operations touching the same namespace so a second
 * request can never observe the first request's intermediate $out/rename state.
 * Each key owns a promise chain: a task waits on the previous entry, appends a
 * gate that only it can release, and runs once all requested keys are held.
 * Releasing a gate resolves the chain one step at a time, never skipping waiters.
 */
export class NamespaceLockRegistry {
	private readonly queues = new Map<string, Promise<unknown>>();

	async withLock<T>(keys: string[], task: () => Promise<T>): Promise<T> {
		const uniqueKeys = [...new Set(keys)].sort();
		if (uniqueKeys.length === 0) {
			throw new Error('NamespaceLockRegistry: at least one lock key is required');
		}

		const acquired: Array<{ key: string; chain: Promise<unknown>; release: () => void }> = [];
		try {
			for (const key of uniqueKeys) {
				const previous = this.queues.get(key) ?? Promise.resolve();
				let releaseGate: () => void = () => {};
				const gate = new Promise<void>(resolve => {
					releaseGate = resolve;
				});
				// The stored chain only settles when THIS holder releases, so later
				// waiters cannot start early even if several are queued on the key.
				const chain = previous.then(() => gate);
				this.queues.set(key, chain);
				await previous;
				acquired.push({ key, chain, release: releaseGate });
			}
			return await task();
		} finally {
			for (const entry of acquired) {
				entry.release();
				// Prune a settled tail so the registry does not grow forever; leave
				// entries a waiting task has already replaced.
				if (this.queues.get(entry.key) === entry.chain) {
					this.queues.delete(entry.key);
				}
			}
		}
	}
}

export const namespaceLocks = new NamespaceLockRegistry();

function namespaceKey(dbName: string, collectionName: string): string {
	return `${dbName}.${collectionName}`;
}

/**
 * Runs an operation while holding the locks of every namespace it touches.
 */
export async function withNamespaceLocks<T>(
	dbName: string,
	collections: string[],
	task: () => Promise<T>,
): Promise<T> {
	const uniqueKeys = [...new Set(collections.map(name => namespaceKey(dbName, name)))];
	return namespaceLocks.withLock(uniqueKeys, task);
}
