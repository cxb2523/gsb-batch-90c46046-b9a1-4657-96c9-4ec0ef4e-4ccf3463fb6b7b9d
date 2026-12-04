'use client';

import { createContext, ReactNode, useContext, useRef, useState, useTransition } from 'react';
import {
	collectSidebarDatabaseInformation,
	getServerInfo,
	getViewerInfo,
	listDatabases,
} from '@/actions/databaseOperation';
import { DatabaseContent } from '@/components/custom/database-content';
import { Database, ServerInfo } from '@/lib/types/mongo';

interface ViewerInfo {
	isAccountAdmin: boolean;
	canCreateDatabase: boolean;
	globalReadonly: boolean;
}

export interface ShellData {
	databases: Database[];
	totalSize?: number;
	serverInfo?: ServerInfo;
	viewer?: ViewerInfo;
	error?: string;
}

interface DatabaseFetcherProps {
	initial: ShellData;
	children: ReactNode;
}

interface DatabaseFetcherContextType {
	reloadData: () => Promise<void>;
	databases: Database[];
	canCreate: boolean;
}

const DatabaseFetcherContext = createContext<DatabaseFetcherContextType | null>(null);

export function useDatabaseFetcher() {
	const context = useContext(DatabaseFetcherContext);
	if (!context) {
		throw new Error('useDatabaseFetcher must be used within a DatabaseFetcherProvider');
	}
	return context;
}

export function DatabaseFetcher({ initial, children }: DatabaseFetcherProps) {
	const [databases, setDatabases] = useState<Database[]>(initial.databases);
	const [totalSize, setTotalSize] = useState<number | undefined>(initial.totalSize);
	const [serverInfo, setServerInfo] = useState<ServerInfo | undefined>(initial.serverInfo);
	const [viewer, setViewer] = useState<ViewerInfo | undefined>(initial.viewer);
	const [error, setError] = useState<string | undefined>(initial.error);
	const [isPending, startTransition] = useTransition();
	const inflightRef = useRef<Promise<void> | null>(null);

	const fetchAllData = async () => {
		try {
			const [databasesResult, dbListResult, serverInfoResult, viewerResult] = await Promise.all([
				collectSidebarDatabaseInformation(),
				listDatabases(),
				getServerInfo(),
				getViewerInfo(),
			]);

			setViewer(viewerResult);

			if (!databasesResult.success) {
				setDatabases([]);
				setTotalSize(undefined);
				setServerInfo(undefined);
				setError(databasesResult.error);
				return;
			}

			setError(undefined);
			setDatabases(databasesResult.data);
			setTotalSize(dbListResult.success ? dbListResult.data.totalSize : undefined);
			setServerInfo(serverInfoResult.success ? serverInfoResult.data : undefined);
		} catch (e) {
			setError(e instanceof Error ? e.message : 'Unknown error');
		}
	};

	const reloadData = () => {
		// Coalesce concurrent refreshes and resolve only once the fresh sidebar
		// data (counts, sizes, write flags) has actually been fetched, so callers
		// never navigate against a mid-operation snapshot.
		if (!inflightRef.current) {
			const inflight = new Promise<void>(resolve => {
				startTransition(() => {
					void fetchAllData().finally(resolve);
				});
			});
			inflightRef.current = inflight.finally(() => {
				if (inflightRef.current === inflight) inflightRef.current = null;
			});
		}
		return inflightRef.current;
	};

	const globalReadonly = viewer?.globalReadonly ?? false;
	const canCreate = !globalReadonly && (viewer?.canCreateDatabase ?? false);
	const canWrite =
		!globalReadonly &&
		databases.some(
			database => database.canWrite || database.collections.some(entry => entry.canWrite),
		);

	return (
		<DatabaseFetcherContext.Provider value={{ reloadData, databases, canCreate }}>
			<DatabaseContent
				databases={databases}
				totalSize={totalSize}
				serverInfo={serverInfo}
				isAccountAdmin={viewer?.isAccountAdmin ?? false}
				canCreateDatabase={viewer?.canCreateDatabase ?? false}
				globalReadonly={globalReadonly}
				canCreate={canCreate}
				canWrite={canWrite}
				error={error}
				loading={isPending}
			>
				{children}
			</DatabaseContent>
		</DatabaseFetcherContext.Provider>
	);
}
