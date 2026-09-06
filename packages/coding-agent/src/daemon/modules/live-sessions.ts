/**
 * `live-sessions` module: the registry behind `omp attach`
 * (`session/live-attach-protocol.ts`).
 *
 * One unit per project scope is the registry. Every interactive omp session
 * in that repository attaches one tunnel and registers its endpoint; the
 * registry lists them and forwards a `send` to the hosting session, answering
 * only after that session accepted or refused the message. It holds no
 * mailbox: an absent endpoint fails the send at once.
 */
import { type } from "@oh-my-pi/omptype";
import { isRecord } from "@oh-my-pi/pi-utils";
import { lineReader } from "../../irc/mesh-protocol";
import {
	LIVE_SESSION_PROTOCOL_VERSION,
	LIVE_SESSIONS_KIND,
	LIVE_SESSIONS_LIST_METHOD,
	LIVE_SESSIONS_REGISTRY_KEY,
	LIVE_SESSIONS_SEND_METHOD,
	type LiveSessionDelivery,
	type LiveSessionDown,
	type LiveSessionInfo,
	type LiveSessionRegistration,
	type LiveSessionSendParams,
} from "../../session/live-attach-protocol";
import type { DaemonModule, ModuleContext, ModuleTunnel, ModuleUnit } from "../module";
import { projectScope, type UnitPolicy } from "../protocol";

/**
 * How long a forwarded message waits for the hosting session's answer. The
 * session answers as soon as it queued the message, so this only bounds a
 * stalled process; the sender then reports failure and may retry.
 */
const DELIVERY_TIMEOUT_MS = 5_000;

const POLICY: UnitPolicy = { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" };

const Registration = type({
	version: "number",
	endpointId: "string > 0",
	sessionId: "string > 0",
	"title?": "string",
	startedAt: "string > 0",
	cwd: "string > 0",
	"+": "reject",
});
const ListParams = type({ projectDir: "string > 0", "+": "reject" });
const SendParams = type({
	projectDir: "string > 0",
	endpointId: "string > 0",
	sessionId: "string > 0",
	message: "string",
	"+": "reject",
});

function parseRegistration(value: unknown): LiveSessionRegistration {
	const registration = Registration(value);
	if (registration instanceof type.errors) throw new Error(`Invalid live session: ${registration.summary}`);
	if (registration.version !== LIVE_SESSION_PROTOCOL_VERSION) {
		throw new Error(`Unsupported live session protocol version: ${registration.version}`);
	}
	return { ...registration, version: LIVE_SESSION_PROTOCOL_VERSION };
}

function emit(tunnel: ModuleTunnel, message: LiveSessionDown): void {
	tunnel.send(`${JSON.stringify(message)}\n`);
}

interface HostedSession {
	tunnel: ModuleTunnel;
	registration: LiveSessionRegistration;
}

/** A message forwarded to `tunnel`, awaiting that session's answer. */
interface Delivery {
	tunnel: ModuleTunnel;
	resolve: () => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

class RegistryUnit implements ModuleUnit {
	label = "live sessions";
	readonly ready = Promise.resolve();
	readonly exited: Promise<{ exitCode?: number; reason?: string }>;
	readonly #exit = Promise.withResolvers<{ exitCode?: number; reason?: string }>();
	readonly #tunnels = new Set<ModuleTunnel>();
	readonly #sessions = new Map<string, HostedSession>();
	readonly #endpoints = new Map<ModuleTunnel, string>();
	readonly #deliveries = new Map<string, Delivery>();

	constructor() {
		this.exited = this.#exit.promise;
	}

	pids(): number[] {
		return [];
	}

	busy(): boolean {
		return this.#deliveries.size > 0;
	}

	attach(tunnel: ModuleTunnel): void {
		this.#tunnels.add(tunnel);
		tunnel.start(
			lineReader(message => {
				if (isRecord(message)) this.#onMessage(tunnel, message);
			}),
			() => this.#detach(tunnel),
		);
	}

	list(): LiveSessionInfo[] {
		return [...this.#sessions.values()]
			.map(({ registration }) => ({ ...registration }))
			.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
	}

	async send(params: LiveSessionSendParams): Promise<LiveSessionDelivery> {
		const hosted = this.#sessions.get(params.endpointId);
		if (!hosted) throw endpointNotFound(params.endpointId);
		if (hosted.registration.sessionId !== params.sessionId) {
			throw new Error("The OMP process switched sessions; attach again");
		}
		const id = crypto.randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const timer = setTimeout(() => {
			if (this.#deliveries.delete(id)) {
				reject(new Error("Timed out waiting for the live session to accept the message"));
			}
		}, DELIVERY_TIMEOUT_MS);
		timer.unref();
		this.#deliveries.set(id, { tunnel: hosted.tunnel, resolve, reject, timer });
		emit(hosted.tunnel, {
			t: "deliver",
			id,
			endpointId: params.endpointId,
			sessionId: params.sessionId,
			message: params.message,
		});
		await promise;
		return { endpointId: params.endpointId, sessionId: params.sessionId };
	}

	#onMessage(tunnel: ModuleTunnel, message: Record<string, unknown>): void {
		if (!this.#tunnels.has(tunnel) || typeof message.id !== "string") return;
		const id = message.id;
		switch (message.t) {
			case "register":
				try {
					this.#register(tunnel, parseRegistration(message.registration));
					emit(tunnel, { t: "registered", id });
				} catch (error) {
					emit(tunnel, { t: "rejected", id, error: error instanceof Error ? error.message : String(error) });
				}
				return;
			case "accepted":
				this.#settle(tunnel, id)?.resolve();
				return;
			case "refused":
				this.#settle(tunnel, id)?.reject(
					new Error(
						typeof message.error === "string" && message.error
							? message.error
							: "Live session refused the message",
					),
				);
				return;
		}
	}

	#register(tunnel: ModuleTunnel, registration: LiveSessionRegistration): void {
		const existing = this.#sessions.get(registration.endpointId);
		if (existing && existing.tunnel !== tunnel) {
			throw new Error(`Live session endpoint is already registered: ${registration.endpointId}`);
		}
		const previous = this.#endpoints.get(tunnel);
		if (previous !== undefined && previous !== registration.endpointId) this.#sessions.delete(previous);
		this.#sessions.set(registration.endpointId, { tunnel, registration });
		this.#endpoints.set(tunnel, registration.endpointId);
	}

	/** Take the delivery `id` out of the table; only the session it was forwarded to may answer it. */
	#settle(tunnel: ModuleTunnel, id: string): Delivery | undefined {
		const delivery = this.#deliveries.get(id);
		if (delivery?.tunnel !== tunnel) return undefined;
		clearTimeout(delivery.timer);
		this.#deliveries.delete(id);
		return delivery;
	}

	#detach(tunnel: ModuleTunnel): void {
		if (!this.#tunnels.delete(tunnel)) return;
		const endpointId = this.#endpoints.get(tunnel);
		if (endpointId !== undefined) {
			this.#endpoints.delete(tunnel);
			this.#sessions.delete(endpointId);
		}
		// Deleting the current Map entry while iterating is safe.
		for (const [id, delivery] of this.#deliveries) {
			if (delivery.tunnel !== tunnel) continue;
			this.#settle(tunnel, id);
			delivery.reject(new Error("Live session disconnected before accepting the message"));
		}
	}

	async stop(reason: string): Promise<void> {
		for (const delivery of this.#deliveries.values()) {
			clearTimeout(delivery.timer);
			delivery.reject(new Error("Live session registry stopped before delivering the message"));
		}
		this.#deliveries.clear();
		this.#sessions.clear();
		this.#endpoints.clear();
		const tunnels = [...this.#tunnels];
		this.#tunnels.clear();
		for (const tunnel of tunnels) tunnel.close();
		this.#exit.resolve({ reason });
	}
}

function endpointNotFound(endpointId: string): Error {
	return new Error(`Live session endpoint not found: ${endpointId}`);
}

/** The live registry of the repository at `projectDir`; undefined while no session there is attached. */
function registry(context: ModuleContext, projectDir: string): RegistryUnit | undefined {
	const unit = context.unit(projectScope(projectDir), LIVE_SESSIONS_REGISTRY_KEY);
	return unit instanceof RegistryUnit ? unit : undefined;
}

/** Live session registry, one project-scoped unit (key: `LIVE_SESSIONS_REGISTRY_KEY`). */
export const liveSessionsModule: DaemonModule = {
	kind: LIVE_SESSIONS_KIND,
	version: LIVE_SESSION_PROTOCOL_VERSION,
	policy: () => POLICY,
	open: () => new RegistryUnit(),
	async call(context, method, params) {
		switch (method) {
			case LIVE_SESSIONS_LIST_METHOD: {
				const target = ListParams(params);
				if (target instanceof type.errors) throw new Error(`invalid live-sessions list params: ${target.summary}`);
				return registry(context, target.projectDir)?.list() ?? [];
			}
			case LIVE_SESSIONS_SEND_METHOD: {
				const target = SendParams(params);
				if (target instanceof type.errors) throw new Error(`invalid live-sessions send params: ${target.summary}`);
				const unit = registry(context, target.projectDir);
				if (!unit) throw endpointNotFound(target.endpointId);
				return unit.send(target);
			}
			default:
				throw new Error(`unknown live-sessions method: ${method}`);
		}
	},
};
