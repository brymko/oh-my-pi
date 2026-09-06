import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isRecord } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { canonicalProjectDir, daemonClient, probeDaemon } from "../daemon/client";
import { type DaemonClient, type DaemonTunnel, projectScope } from "../daemon/protocol";
import { lineReader } from "../irc/mesh-protocol";
import {
	LIVE_SESSION_PROTOCOL_VERSION,
	LIVE_SESSIONS_KIND,
	LIVE_SESSIONS_LIST_METHOD,
	LIVE_SESSIONS_REGISTRY_KEY,
	LIVE_SESSIONS_SEND_METHOD,
	type LiveSessionDelivery,
	type LiveSessionDown,
	type LiveSessionInfo,
	type LiveSessionListParams,
	type LiveSessionRegistration,
	type LiveSessionSendParams,
	type LiveSessionUp,
} from "./live-attach-protocol";

const LIVE_SESSION_RETRY_MS = 250;
/** Initial delay before retrying registration against a daemon that lacks the live-sessions module. */
const UNAVAILABLE_RETRY_INITIAL_MS = 5_000;
/** Maximum exponential-backoff delay between those retries. */
const UNAVAILABLE_RETRY_MAX_MS = 60_000;
/** Bound on opening and attaching the registry unit once the daemon answered. */
const ATTACH_TIMEOUT_MS = 10_000;

interface AttachSession {
	readonly isDisposed: boolean;
	readonly sessionManager: {
		getCwd(): string;
		getSessionId(): string;
		getSessionName(): string | undefined;
		onLocationChanged(callback: () => void): () => void;
		onSessionNameChanged(callback: () => void): () => void;
	};
	queueNonInterruptingUserMessage(content: string, expectedSessionId: string, expectedCwd: string): Promise<void>;
	registerSessionChangeCallback(callback: () => void): () => void;
	waitForSessionTransition(): Promise<void>;
}

/** Owns one process-local registry registration; closing it stops retries and unregisters the session. */
export interface LiveSessionRegistrationHandle {
	readonly endpointId: string;
	close(): Promise<void>;
}

/** Input for an acknowledged message delivery to one exact live session identity. */
export interface LiveSessionMessage {
	endpointId: string;
	sessionId: string;
	cwd: string;
	message: string;
}

/** Owns one registered endpoint on the daemon's registry until it is closed or its link is lost. */
export interface LiveSessionHost {
	/** Republish mutable session metadata without changing the endpoint identity. */
	update(registration: LiveSessionRegistration): Promise<void>;
	/** Remove the registration by closing its tunnel. */
	close(): Promise<void>;
}

/** Handles one inbound message; successful settlement is the delivery acknowledgement. */
export type LiveSessionMessageSink = (message: string) => Promise<void> | void;

/**
 * Opens a {@link LiveSessionHost}. `onLost` fires once when an open host's
 * link ends without {@link LiveSessionHost.close} (the daemon restarted or the
 * registry stopped); the host is dead then and the caller registers anew.
 */
export type LiveSessionHostFactory = (
	projectDir: string,
	registration: LiveSessionRegistration,
	sink: LiveSessionMessageSink,
	onLost: () => void,
) => Promise<LiveSessionHost>;

/** The running daemon does not serve this build's live-sessions protocol. */
export class LiveSessionUnavailableError extends Error {}

interface PublishedSessionIdentity {
	generation: number;
	cwd: string;
	projectDir: string;
	sessionId: string;
}

function requireLiveSessions(daemon: DaemonClient): void {
	if (daemon.welcome.caps[LIVE_SESSIONS_KIND] !== LIVE_SESSION_PROTOCOL_VERSION) {
		throw new LiveSessionUnavailableError(
			"The running omp daemon does not serve this build's live session attachment; restart it",
		);
	}
}

async function canonicalAttachProjectDir(cwd: string): Promise<string> {
	const repositoryRoot = vcs.repo(cwd)?.root();
	return canonicalProjectDir(repositoryRoot ?? cwd);
}

/**
 * Run `call` on the running daemon, or `absent` when none answers. Attach
 * clients never start a daemon: live sessions exist only on a running one.
 */
async function withRunningDaemon<T>(absent: () => T, call: (daemon: DaemonClient) => Promise<T>): Promise<T> {
	const daemon = await probeDaemon();
	if (!daemon) return absent();
	try {
		requireLiveSessions(daemon);
		return await call(daemon);
	} finally {
		daemon.close();
	}
}

/** List live interactive sessions in the repository scope containing `cwd`. */
export async function listLiveAttachSessions(cwd: string): Promise<LiveSessionInfo[]> {
	const params: LiveSessionListParams = { projectDir: await canonicalAttachProjectDir(cwd) };
	return withRunningDaemon(
		() => [],
		daemon => daemon.call<LiveSessionInfo[]>(LIVE_SESSIONS_KIND, LIVE_SESSIONS_LIST_METHOD, params),
	);
}

/** Deliver a noninterrupting message and resolve only after the target process acknowledges queueing it. */
export async function sendLiveSessionMessage(input: LiveSessionMessage): Promise<LiveSessionDelivery> {
	const params: LiveSessionSendParams = {
		projectDir: await canonicalAttachProjectDir(input.cwd),
		endpointId: input.endpointId,
		sessionId: input.sessionId,
		message: input.message,
	};
	return withRunningDaemon(
		() => {
			throw new Error(`Live session endpoint not found: ${input.endpointId}`);
		},
		daemon => daemon.call<LiveSessionDelivery>(LIVE_SESSIONS_KIND, LIVE_SESSIONS_SEND_METHOD, params),
	);
}

/** One endpoint registered on the daemon's registry unit over its own tunnel. */
class DaemonLiveSessionHost implements LiveSessionHost {
	readonly #daemon: DaemonClient;
	readonly #tunnel: DaemonTunnel;
	readonly #lease: string | undefined;
	readonly #sink: LiveSessionMessageSink;
	readonly #offReconnect: () => void;
	/** Fires `onLost`; cleared once the host is closed or lost. */
	#lost: (() => void) | undefined;
	#closed = false;
	/** The identity deliveries must name; set as soon as it is sent, so a delivery for the previous one is refused. */
	#registration: LiveSessionRegistration;
	readonly #registering = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();

	static async open(
		projectDir: string,
		registration: LiveSessionRegistration,
		sink: LiveSessionMessageSink,
		onLost: () => void,
	): Promise<LiveSessionHost> {
		const daemon = await daemonClient();
		requireLiveSessions(daemon);
		const signal = AbortSignal.timeout(ATTACH_TIMEOUT_MS);
		const opened = await daemon.open(
			{
				kind: LIVE_SESSIONS_KIND,
				scope: projectScope(projectDir),
				key: LIVE_SESSIONS_REGISTRY_KEY,
				label: "live sessions",
			},
			signal,
		);
		let tunnel: DaemonTunnel;
		try {
			tunnel = await daemon.attach(opened.unit.id, undefined, signal);
		} catch (error) {
			// Not attached: the lease would keep the unit alive for nothing.
			if (opened.lease) void daemon.release(opened.lease).catch(() => {});
			throw error;
		}
		const host = new DaemonLiveSessionHost(daemon, tunnel, opened.lease, registration, sink);
		try {
			await host.update(registration);
		} catch (error) {
			await host.close();
			throw error;
		}
		// Armed only now: a link that ends during registration rejects `update` above instead.
		host.#lost = onLost;
		return host;
	}

	constructor(
		daemon: DaemonClient,
		tunnel: DaemonTunnel,
		lease: string | undefined,
		registration: LiveSessionRegistration,
		sink: LiveSessionMessageSink,
	) {
		this.#daemon = daemon;
		this.#tunnel = tunnel;
		this.#lease = lease;
		this.#registration = registration;
		this.#sink = sink;
		// Leases and tunnels die with the daemon connection.
		this.#offReconnect = daemon.onReconnect(() => this.#lose());
		tunnel.start(
			lineReader(message => {
				if (!this.#closed && isRecord(message)) this.#onMessage(message as unknown as LiveSessionDown);
			}),
			() => this.#lose(),
		);
	}

	async update(registration: LiveSessionRegistration): Promise<void> {
		if (this.#closed) throw new Error("Live session host is closed");
		this.#registration = registration;
		const id = crypto.randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		this.#registering.set(id, { resolve, reject });
		this.#emit({ t: "register", id, registration });
		await promise;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#lost = undefined;
		this.#offReconnect();
		this.#tunnel.close();
		for (const pending of this.#registering.values()) pending.reject(new Error("Live session link closed"));
		this.#registering.clear();
		// A lease of a replaced daemon connection is already gone.
		if (this.#lease) await this.#daemon.release(this.#lease).catch(() => {});
	}

	#lose(): void {
		if (this.#closed) return;
		const lost = this.#lost;
		void this.close();
		lost?.();
	}

	#emit(message: LiveSessionUp): void {
		this.#tunnel.send(`${JSON.stringify(message)}\n`);
	}

	#onMessage(message: LiveSessionDown): void {
		switch (message.t) {
			case "registered":
			case "rejected": {
				const pending = this.#registering.get(message.id);
				if (!pending) return;
				this.#registering.delete(message.id);
				if (message.t === "registered") pending.resolve();
				else pending.reject(new Error(message.error));
				return;
			}
			case "deliver":
				void this.#deliver(message);
				return;
		}
	}

	async #deliver(message: Extract<LiveSessionDown, { t: "deliver" }>): Promise<void> {
		const { id } = message;
		const current = this.#registration;
		if (current.endpointId !== message.endpointId || current.sessionId !== message.sessionId) {
			this.#emit({ t: "refused", id, error: "Live session registration changed before delivery" });
			return;
		}
		try {
			await this.#sink(message.message);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			logger.warn("Live session message sink failed", { endpointId: message.endpointId, error: detail });
			if (!this.#closed) this.#emit({ t: "refused", id, error: detail });
			return;
		}
		if (!this.#closed) this.#emit({ t: "accepted", id });
	}
}

/** Host one interactive session on the daemon's registry of the repository at `projectDir`. */
export const createLiveSessionHost: LiveSessionHostFactory = (projectDir, registration, sink, onLost) =>
	DaemonLiveSessionHost.open(projectDir, registration, sink, onLost);

/** Register through an injectable host factory for the distribution smoke probe. */
export async function startLiveSessionRegistrationWithHost(
	session: AttachSession,
	createHost: LiveSessionHostFactory,
): Promise<LiveSessionRegistrationHandle> {
	const endpointId = crypto.randomUUID();
	const startedAt = new Date().toISOString();
	let active: { projectDir: string; host: LiveSessionHost } | undefined;
	let publishedIdentity: PublishedSessionIdentity | undefined;
	let identityGeneration = 0;
	let closed = false;
	let updateQueued = false;
	let retryTimer: NodeJS.Timeout | undefined;
	let updateInFlight = Promise.resolve();
	let retryNotBefore = 0;
	let unavailableRetryMs = UNAVAILABLE_RETRY_INITIAL_MS;

	const registration = (sessionId: string, cwd: string): LiveSessionRegistration => ({
		version: LIVE_SESSION_PROTOCOL_VERSION,
		endpointId,
		sessionId,
		title: session.sessionManager.getSessionName(),
		startedAt,
		cwd,
	});
	const identityIsCurrent = (identity: PublishedSessionIdentity): boolean =>
		!closed &&
		identity.generation === identityGeneration &&
		session.sessionManager.getSessionId() === identity.sessionId &&
		path.resolve(session.sessionManager.getCwd()) === identity.cwd;
	const deliver = async (message: string): Promise<void> => {
		const identity = publishedIdentity;
		if (!identity || !identityIsCurrent(identity)) {
			throw new Error("The OMP process changed sessions or repositories; attach again");
		}
		await session.queueNonInterruptingUserMessage(message, identity.sessionId, identity.cwd);
	};
	const publish = async (): Promise<void> => {
		if (closed || session.isDisposed) return;
		await session.waitForSessionTransition();
		if (closed || session.isDisposed) return;
		const generation = identityGeneration;
		const cwd = path.resolve(session.sessionManager.getCwd());
		const sessionId = session.sessionManager.getSessionId();
		const projectDir = await canonicalAttachProjectDir(cwd);
		const identity: PublishedSessionIdentity = { generation, cwd, projectDir, sessionId };
		if (!identityIsCurrent(identity)) return;
		const nextRegistration = registration(identity.sessionId, identity.cwd);
		if (active?.projectDir === identity.projectDir) {
			const currentHost = active.host;
			try {
				await currentHost.update(nextRegistration);
			} catch (error) {
				if (active?.host === currentHost) {
					active = undefined;
					publishedIdentity = undefined;
				}
				await currentHost.close().catch(() => undefined);
				throw error;
			}
		} else {
			const previousHost = active?.host;
			active = undefined;
			publishedIdentity = undefined;
			await previousHost?.close();
			if (!identityIsCurrent(identity)) return;
			// The daemon restarted or the registry stopped: publish again on a new link.
			const onLost = (): void => {
				if (active?.host !== nextHost) return;
				active = undefined;
				publishedIdentity = undefined;
				schedulePublish();
			};
			const nextHost = await createHost(identity.projectDir, nextRegistration, deliver, onLost);
			if (!identityIsCurrent(identity)) {
				await nextHost.close().catch(() => undefined);
				return;
			}
			active = { projectDir: identity.projectDir, host: nextHost };
		}
		if (identityIsCurrent(identity)) publishedIdentity = identity;
	};
	const scheduleRetry = (delayMs: number): void => {
		if (closed || retryTimer) return;
		retryTimer = setTimeout(() => {
			retryTimer = undefined;
			schedulePublish();
		}, delayMs);
		retryTimer.unref();
	};
	const schedulePublish = (): void => {
		if (closed || updateQueued || retryTimer) return;
		updateQueued = true;
		updateInFlight = updateInFlight
			.then(async () => {
				updateQueued = false;
				const retryDelayMs = retryNotBefore - Date.now();
				if (retryDelayMs > 0) {
					scheduleRetry(retryDelayMs);
					return;
				}
				await publish();
				retryNotBefore = 0;
				unavailableRetryMs = UNAVAILABLE_RETRY_INITIAL_MS;
			})
			.catch(error => {
				logger.warn("Live session registration update failed", { error: String(error) });
				if (closed) return;
				// A daemon serves the module set of its build until it is replaced,
				// so retries against one that lacks live sessions back off instead
				// of repeating at the transient-failure rate.
				const unavailable = error instanceof LiveSessionUnavailableError;
				const retryDelayMs = unavailable ? unavailableRetryMs : LIVE_SESSION_RETRY_MS;
				unavailableRetryMs = unavailable
					? Math.min(unavailableRetryMs * 2, UNAVAILABLE_RETRY_MAX_MS)
					: UNAVAILABLE_RETRY_INITIAL_MS;
				retryNotBefore = Date.now() + retryDelayMs;
				scheduleRetry(retryDelayMs);
			});
	};
	const scheduleIdentityPublish = (): void => {
		identityGeneration++;
		publishedIdentity = undefined;
		schedulePublish();
	};

	const unregisterSessionChange = session.registerSessionChangeCallback(scheduleIdentityPublish);
	const unregisterLocationChange = session.sessionManager.onLocationChanged(scheduleIdentityPublish);
	const unregisterSessionNameChange = session.sessionManager.onSessionNameChanged(schedulePublish);
	schedulePublish();

	return {
		endpointId,
		async close(): Promise<void> {
			if (closed) return;
			closed = true;
			publishedIdentity = undefined;
			unregisterSessionChange();
			clearTimeout(retryTimer);
			retryTimer = undefined;
			unregisterLocationChange();
			unregisterSessionNameChange();
			await updateInFlight;
			await active?.host.close();
		},
	};
}

/** Publish a live session, track its identity/title/CWD, and retry registry registration until closed. */
export function startLiveSessionRegistration(session: AttachSession): Promise<LiveSessionRegistrationHandle> {
	return startLiveSessionRegistrationWithHost(session, createLiveSessionHost);
}
