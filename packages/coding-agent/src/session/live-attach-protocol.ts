/**
 * Wire protocol of live session attachment: external clients (`omp attach`,
 * editor integrations) list the interactive omp sessions of one repository
 * and deliver noninterrupting messages to them through the daemon's
 * `live-sessions` module.
 *
 * Each interactive session attaches one tunnel (LF-delimited JSON) to its
 * repository's registry unit and registers there. Attach clients use module
 * calls, which never create the unit: a repository without live sessions has
 * no registry.
 *
 * Implementations: `daemon/modules/live-sessions.ts` (registry),
 * `session/live-attach.ts` (session host and attach client).
 */

/** Daemon module kind and `caps` key. */
export const LIVE_SESSIONS_KIND = "live-sessions";
/** Bumped on incompatible changes to the messages, calls, or {@link LiveSessionRegistration} below. */
export const LIVE_SESSION_PROTOCOL_VERSION = 1;
/** The one registry unit key per project scope. */
export const LIVE_SESSIONS_REGISTRY_KEY = "registry";
/** Call method: params {@link LiveSessionListParams}, result {@link LiveSessionInfo}[] (newest first). */
export const LIVE_SESSIONS_LIST_METHOD = "list";
/** Call method: params {@link LiveSessionSendParams}, result {@link LiveSessionDelivery}. */
export const LIVE_SESSIONS_SEND_METHOD = "send";

/** One interactive session hosted by an omp process in this project scope. */
export interface LiveSessionRegistration {
	version: typeof LIVE_SESSION_PROTOCOL_VERSION;
	endpointId: string;
	sessionId: string;
	title?: string;
	startedAt: string;
	/** Resolved working directory of the live process; listings return it verbatim, only the repository root scopes routing. */
	cwd: string;
}

/** Session metadata returned to attach clients. */
export type LiveSessionInfo = LiveSessionRegistration;

/** Identity accepted by the live process after it queued the delivered message. */
export interface LiveSessionDelivery {
	endpointId: string;
	sessionId: string;
}

export interface LiveSessionListParams {
	/** Canonical repository root (`canonicalProjectDir`). */
	projectDir: string;
}

export interface LiveSessionSendParams extends LiveSessionListParams {
	endpointId: string;
	sessionId: string;
	message: string;
}

/** Session host → registry. A tunnel hosts one endpoint; `register` also republishes its metadata. */
export type LiveSessionUp =
	| { t: "register"; id: string; registration: LiveSessionRegistration }
	| { t: "accepted"; id: string }
	| { t: "refused"; id: string; error: string };

/** Registry → session host. `deliver` is answered with `accepted` or `refused` under the same id. */
export type LiveSessionDown =
	| { t: "registered"; id: string }
	| { t: "rejected"; id: string; error: string }
	| { t: "deliver"; id: string; endpointId: string; sessionId: string; message: string };
