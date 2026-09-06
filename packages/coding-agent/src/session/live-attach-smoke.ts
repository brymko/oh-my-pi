import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	createLiveSessionHost,
	type LiveSessionHostFactory,
	type LiveSessionRegistrationHandle,
	LiveSessionUnavailableError,
	listLiveAttachSessions,
	sendLiveSessionMessage,
	startLiveSessionRegistrationWithHost,
} from "./live-attach";
import type { LiveSessionInfo } from "./live-attach-protocol";
import { SessionManager } from "./session-manager";

async function waitForSmokeSessions(
	cwd: string,
	accept: (sessions: LiveSessionInfo[]) => boolean,
	failure: string,
): Promise<LiveSessionInfo[]> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const sessions = await listLiveAttachSessions(cwd);
		if (accept(sessions)) return sessions;
		if (Date.now() >= deadline) throw new Error(failure);
		await Bun.sleep(25);
	}
}

/**
 * Exercise live registration retries, updates, migration, delivery, and
 * cleanup against the daemon's `live-sessions` module (distribution smoke
 * test). Run under `isolateDaemonForSmokeTest`.
 */
export async function smokeTestLiveAttach(): Promise<void> {
	const smokeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-attach-smoke-"));
	const projectA = path.join(smokeRoot, "project-a");
	const projectASubdir = path.join(projectA, "packages", "app");
	const projectB = path.join(smokeRoot, "project-b");
	// The smallest layout VCS discovery accepts as a repository: its root scopes the registry.
	const gitDir = path.join(projectA, ".git");
	await Promise.all([
		fs.mkdir(path.join(gitDir, "objects"), { recursive: true }),
		fs.mkdir(path.join(gitDir, "refs"), { recursive: true }),
		fs.mkdir(projectASubdir, { recursive: true }),
		fs.mkdir(projectB, { recursive: true }),
	]);
	await Bun.write(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
	const sessionChanges = new Set<() => void>();
	const cwdChanges = new Set<() => void>();
	const titleChanges = new Set<() => void>();
	const deliveries: Array<{ message: string; sessionId: string }> = [];
	const sessionManager = SessionManager.inMemory(projectA);
	let sessionId = "smoke-session-a";
	let title: string | undefined = "Attach smoke";
	let pendingSessionTransition: Promise<void> | undefined;
	let notifySessionTransitionWait: (() => void) | undefined;
	const session = {
		isDisposed: false,
		sessionManager: {
			getCwd: () => sessionManager.getCwd(),
			getSessionId: () => sessionId,
			getSessionName: () => title,
			onLocationChanged(callback: () => void) {
				cwdChanges.add(callback);
				const unsubscribe = sessionManager.onLocationChanged(callback);
				return () => {
					cwdChanges.delete(callback);
					unsubscribe();
				};
			},
			onSessionNameChanged(callback: () => void) {
				titleChanges.add(callback);
				return () => {
					titleChanges.delete(callback);
				};
			},
		},
		async queueNonInterruptingUserMessage(message: string, expectedSessionId: string) {
			if (expectedSessionId !== sessionId) throw new Error("smoke delivery targeted a stale session");
			deliveries.push({ message, sessionId: expectedSessionId });
		},
		registerSessionChangeCallback(callback: () => void) {
			sessionChanges.add(callback);
			return () => {
				sessionChanges.delete(callback);
			};
		},
		async waitForSessionTransition() {
			const pending = pendingSessionTransition;
			if (!pending) return;
			notifySessionTransitionWait?.();
			await pending;
		},
	};
	let registration: LiveSessionRegistrationHandle | undefined;
	let hostAttempts = 0;
	const hostAttemptTimes: number[] = [];
	const createSmokeHost: LiveSessionHostFactory = async (projectDir, nextRegistration, sink, onLost) => {
		hostAttempts++;
		hostAttemptTimes.push(performance.now());
		if (hostAttempts === 1) throw new Error("intentional initial live registration failure");
		if (hostAttempts === 2) throw new LiveSessionUnavailableError("intentional incompatible daemon");
		return createLiveSessionHost(projectDir, nextRegistration, sink, onLost);
	};
	const notify = (callbacks: Set<() => void>): void => {
		for (const callback of callbacks) callback();
	};
	try {
		registration = await startLiveSessionRegistrationWithHost(session, createSmokeHost);
		await waitForSmokeSessions(
			projectA,
			sessions =>
				sessions.length === 1 &&
				sessions[0]?.endpointId === registration?.endpointId &&
				sessions[0]?.sessionId === sessionId &&
				sessions[0]?.title === title &&
				sessions[0]?.cwd === path.resolve(projectA),
			"initial live session registration was not listed after retry",
		);
		if (hostAttempts < 3) throw new Error("initial live session registration did not retry");
		const unavailableRetryMs = (hostAttemptTimes[2] ?? 0) - (hostAttemptTimes[1] ?? 0);
		if (unavailableRetryMs < 4_500) {
			throw new Error(`incompatible daemon retry was too fast: ${unavailableRetryMs}ms`);
		}

		const send = async (cwd: string, message: string): Promise<void> => {
			const deliveryIndex = deliveries.length;
			const sent = await sendLiveSessionMessage({
				endpointId: registration?.endpointId ?? "",
				sessionId,
				cwd,
				message,
			});
			const delivered = deliveries[deliveryIndex];
			if (
				sent.endpointId !== registration?.endpointId ||
				sent.sessionId !== sessionId ||
				delivered?.message !== message ||
				delivered.sessionId !== sessionId ||
				deliveries.length !== deliveryIndex + 1
			) {
				throw new Error("live session message was not acknowledged by the target session");
			}
		};
		await send(projectA, "smoke message a");

		title = "Attach smoke renamed";
		notify(titleChanges);
		await waitForSmokeSessions(
			projectA,
			sessions => sessions.length === 1 && sessions[0]?.title === title,
			"live session title update was not listed",
		);

		sessionId = "smoke-session-b";
		notify(sessionChanges);
		await waitForSmokeSessions(
			projectA,
			sessions => sessions.length === 1 && sessions[0]?.sessionId === sessionId,
			"live session identity update was not listed",
		);

		await sessionManager.moveTo(projectASubdir);
		await waitForSmokeSessions(
			projectA,
			sessions =>
				sessions.length === 1 &&
				sessions[0]?.endpointId === registration?.endpointId &&
				sessions[0]?.cwd === path.resolve(projectASubdir),
			"same-repository CWD update changed registry scope or did not report the actual session CWD",
		);
		await send(projectASubdir, "smoke message from project subdirectory");

		await sessionManager.moveTo(projectB);
		await waitForSmokeSessions(
			projectB,
			sessions =>
				sessions.length === 1 &&
				sessions[0]?.endpointId === registration?.endpointId &&
				sessions[0]?.sessionId === sessionId,
			"live session repository migration was not listed in the new registry",
		);
		await waitForSmokeSessions(
			projectA,
			sessions => sessions.length === 0,
			"live session repository migration remained listed in the old registry",
		);
		await send(projectB, "smoke message b");

		const rejectedTransition = Promise.withResolvers<void>();
		const transitionWaitStarted = Promise.withResolvers<void>();
		const committedSessionId = sessionId;
		pendingSessionTransition = rejectedTransition.promise;
		notifySessionTransitionWait = transitionWaitStarted.resolve;
		sessionId = "smoke-session-rejected";
		sessionManager.setCwdWithoutRelocation(projectA);
		await transitionWaitStarted.promise;
		try {
			const [committedSessions, rejectedSessions] = await Promise.all([
				listLiveAttachSessions(projectB),
				listLiveAttachSessions(projectA),
			]);
			if (committedSessions.length !== 1 || committedSessions[0]?.sessionId !== committedSessionId) {
				throw new Error("live session registration changed before the session transition settled");
			}
			if (rejectedSessions.length !== 0) {
				throw new Error("rejected session transition was published in the target registry");
			}
		} finally {
			sessionId = committedSessionId;
			pendingSessionTransition = undefined;
			notifySessionTransitionWait = undefined;
			rejectedTransition.resolve();
		}
		await sessionManager.moveTo(projectA);
		await waitForSmokeSessions(
			projectA,
			sessions =>
				sessions.length === 1 &&
				sessions[0]?.endpointId === registration?.endpointId &&
				sessions[0]?.sessionId === sessionId,
			"live session rollback was not republished in the original registry",
		);
		await waitForSmokeSessions(
			projectB,
			sessions => sessions.length === 0,
			"live session rollback remained listed in the rejected registry",
		);
		await send(projectA, "smoke message after rollback");

		await registration.close();
		registration = undefined;
		if (sessionChanges.size !== 0 || cwdChanges.size !== 0 || titleChanges.size !== 0) {
			throw new Error("live session registration callbacks remained subscribed after close");
		}
		await waitForSmokeSessions(
			projectA,
			sessions => sessions.length === 0,
			"closed live session remained registered",
		);
	} finally {
		await registration?.close().catch(() => undefined);
		await fs.rm(smokeRoot, { recursive: true, force: true });
	}
}
