import type { Mode } from "@shared/storage/types"
import type { ActiveSession } from "./cline-session-factory"
import type { SdkSessionConfigBuilder } from "./sdk-session-config-builder"
import type { SdkInitialMessages, SdkSessionHost } from "./session-host"
import type { TaskProxy } from "./task-proxy"
import type { VscodeSessionHost } from "./vscode-session-host"

type SessionConfig = Awaited<ReturnType<SdkSessionConfigBuilder["build"]>>

export interface SessionRebuildOptions {
	sessionConfigBuilder: SdkSessionConfigBuilder
	getTask: () => TaskProxy | undefined
	getWorkspaceRoot: () => Promise<string>
	loadInitialMessages: (sdkHost: SdkSessionHost, sessionId: string) => Promise<SdkInitialMessages>
	buildStartSessionInput: (
		config: SessionConfig,
		input: { cwd: string; mode: Mode },
	) => Parameters<VscodeSessionHost["start"]>[0]
}

/** Prepare the replacement while the old session is still available if history recovery fails. */
export async function prepareSessionRebuild(options: SessionRebuildOptions, session: ActiveSession, mode: Mode) {
	const { sessionId, sdkHost, startResult } = session
	const task = options.getTask()
	const runtime = startResult?.runtimeConfig
	const manifest = startResult?.manifest
	const workspaceRoot = runtime?.workspaceRoot?.trim() || manifest?.workspace_root?.trim()
	const cwd = runtime?.cwd?.trim() || manifest?.cwd?.trim() || workspaceRoot || (await options.getWorkspaceRoot())
	const config = await options.sessionConfigBuilder.build({ cwd, mode, ...(workspaceRoot ? { workspaceRoot } : {}) })
	config.sessionId = sessionId

	const initialMessages = await options.loadInitialMessages(sdkHost, sessionId)
	// The SDK can also return an empty array for an unreadable transcript.
	if (!initialMessages.length && task?.taskId === sessionId) {
		const messages = task.messageStateHandler.getClineMessages()
		if (
			messages.some(
				(message) =>
					message.type === "say" &&
					(message.say === "task" || message.say === "user_feedback" || message.say === "text"),
			)
		) {
			throw new Error("Could not load the conversation history for this task")
		}
	}
	return { config, initialMessages, cwd }
}
