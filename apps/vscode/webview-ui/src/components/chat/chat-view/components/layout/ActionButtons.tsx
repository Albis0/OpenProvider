import type { ApiProvider } from "@shared/api"
import type { ClineMessage } from "@shared/ExtensionMessage"
import { toLegacyApiProvider } from "@shared/model-catalog/provider-helpers"
import { RetryWithProviderRequest } from "@shared/proto/cline/task"
import type { Mode } from "@shared/storage/types"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import type React from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ProviderCooldown, useCooldownClock } from "@/components/chat/ProviderCooldown"
import { ProviderRecoveryAction, ProviderRetryFeedback } from "@/components/chat/ProviderRecoveryAction"
import { TaskServiceClient } from "@/services/grpc-client"
import { useExtensionState } from "../../../../../context/ExtensionStateContext"
import { ButtonActionType, getButtonConfigFromState } from "../../shared/buttonConfig"
import type { ChatState, MessageHandlers } from "../../types/chatTypes"

interface ActionButtonsProps {
	task?: ClineMessage
	messages: ClineMessage[]
	chatState: ChatState
	messageHandlers: MessageHandlers
	mode: Mode
}

interface FooterAction {
	identity: string
	taskId?: string
	retry?: { provider: ApiProvider; modelId: string }
	failed?: boolean
}

function matchesAction(action: FooterAction | undefined, identity: string, taskId?: string): boolean {
	return action?.identity === identity && (!taskId || !action.taskId || action.taskId === taskId)
}

/**
 * Action buttons area including approve/reject buttons
 */
export const ActionButtons: React.FC<ActionButtonsProps> = ({ task, messages, chatState, mode, messageHandlers }) => {
	const { inputValue, selectedImages, selectedFiles, setSendingDisabled } = chatState
	const { apiConfiguration, turnState, foregroundCommandRunning, providerRetryAt, providerRecovery, currentTaskItem } =
		useExtensionState()
	const taskId = currentTaskItem?.id ?? providerRecovery?.taskId

	// Tracks the ask the user last acted on. Clicking a footer button latches this so the
	// buttons disable immediately (and survive the trailing bookkeeping re-renders before the
	// backend advances the turn). It is a ref, not state, so it can be compared against the
	// current ask during render without scheduling an extra update.
	const processedAskRef = useRef<FooterAction | undefined>(undefined)
	// Forces a re-render when the latch flips; the counter value itself is unused.
	const [, bumpRender] = useState(0)

	// Memoize last messages to avoid unnecessary recalculations
	const [lastMessage, secondLastMessage] = useMemo(() => {
		const len = messages.length
		return len > 0 ? [messages[len - 1], messages[len - 2]] : [undefined, undefined]
	}, [messages])

	// Button configuration is driven by the authoritative backend TurnState when present (SDK
	// path); otherwise it falls back to the legacy tail-walking heuristic. This makes the footer
	// buttons immune to trailing bookkeeping messages and never disagree with the thinking
	// indicator (RC1).
	const buttonConfig = useMemo(() => {
		return getButtonConfigFromState(messages, turnState, mode, foregroundCommandRunning)
	}, [messages, turnState, mode, foregroundCommandRunning])
	const activeProvider = mode === "plan" ? apiConfiguration?.planModeApiProvider : apiConfiguration?.actModeApiProvider
	const provider = activeProvider ? toLegacyApiProvider(activeProvider) : undefined
	const retryAt = task && provider && buttonConfig.primaryAction === "retry" ? providerRetryAt?.[provider] : undefined
	const now = useCooldownClock(retryAt)

	// Identity of the ask that currently owns the footer buttons. The button config objects are
	// shared singletons (e.g. BUTTON_CONFIGS.tool_approve), so two consecutive identical asks
	// (approve → approve) return the same reference. The anchored turn timestamp (or the last
	// message) changes on every new ask, making it the reliable signal that a fresh decision is
	// due even when the config object is identical. Folding the config's button text in also
	// covers a same-anchor transition between different button sets.
	// An error may have no anchor. Status messages appended while a provider is
	// starting must not unlock Retry or Start New Task for that same failed turn.
	const askIdentity =
		turnState?.phase === "error"
			? `error:${task?.ts}:${turnState.seq}`
			: `${turnState?.anchorTs ?? lastMessage?.ts ?? ""}:${buttonConfig.primaryText ?? ""}:${buttonConfig.secondaryText ?? ""}`

	// The buttons are "processing" only while the user's click is being handled for the current
	// ask. Because the latch is keyed on the ask identity, a new ask (even one reusing the same
	// shared config object) is never seen as already-processed, so its buttons are interactive
	// again.
	const currentAction = matchesAction(processedAskRef.current, askIdentity, taskId) ? processedAskRef.current : undefined
	const isProcessing = !!currentAction && !currentAction.failed

	// Mirror the config's sending-disabled flag into chat state whenever the active button set
	// changes.
	useEffect(() => {
		setSendingDisabled(buttonConfig.sendingDisabled)
	}, [buttonConfig, setSendingDisabled])

	// Clear input when transitioning from command_output to api_req
	// This happens when user provides feedback during command execution
	useEffect(() => {
		if (lastMessage?.type === "say" && lastMessage.say === "api_req_started" && secondLastMessage?.ask === "command_output") {
			chatState.setInputValue("")
			chatState.setSelectedImages([])
			chatState.setSelectedFiles([])
		}
	}, [lastMessage?.type, lastMessage?.say, secondLastMessage?.ask, chatState])

	const runAction = useCallback(
		async (action: () => Promise<unknown>, retry?: FooterAction["retry"]) => {
			if (matchesAction(processedAskRef.current, askIdentity, taskId) && !processedAskRef.current?.failed) {
				return
			}
			// Latch this ask as processed and force a render so the buttons disable immediately.
			const pending = { identity: askIdentity, taskId, retry }
			processedAskRef.current = pending
			bumpRender((n) => n + 1)

			try {
				await action()
			} catch {
				// A late rejection belongs to the exact click that started it.
				if (processedAskRef.current === pending) {
					processedAskRef.current = retry ? { ...pending, failed: true } : undefined
					bumpRender((n) => n + 1)
				}
			}
		},
		[askIdentity, taskId],
	)
	const handleActionClick = useCallback(
		(action: ButtonActionType, text?: string, images?: string[], files?: string[]) => {
			void runAction(() => messageHandlers.executeButtonAction(action, text, images, files))
		},
		[messageHandlers, runAction],
	)

	// Keyboard event handler
	const handleKeyDown = useCallback(
		(event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault()
				event.stopPropagation()
				handleActionClick("cancel")
			}
		},
		[handleActionClick],
	)

	useEffect(() => {
		window.addEventListener("keydown", handleKeyDown)
		return () => window.removeEventListener("keydown", handleKeyDown)
	}, [handleKeyDown])

	if (!task) {
		return null
	}

	const { primaryText, secondaryText, primaryAction, secondaryAction, enableButtons } = buttonConfig
	const hasButtons = primaryText || secondaryText
	const isStreaming = task.partial === true
	const canInteract = enableButtons && !isProcessing

	if (!hasButtons) {
		return null
	}

	const opacity = canInteract || isStreaming ? 1 : 0.5
	const recovery =
		primaryAction === "retry" &&
		turnState?.phase === "error" &&
		providerRecovery?.turnSeq === turnState.seq &&
		providerRecovery.taskId === taskId
			? providerRecovery
			: undefined

	return (
		<div className="flex flex-col gap-1 px-3.5">
			{currentAction?.retry && (
				<ProviderRetryFeedback
					{...currentAction.retry}
					failed={!!currentAction.failed}
					recovery={recovery}
					retryAt={providerRetryAt?.[currentAction.retry.provider]}
				/>
			)}
			{provider && retryAt !== undefined && (
				<ProviderCooldown label={`${provider} is rate limited`} now={now} retryAt={retryAt} showRetryTime />
			)}
			{recovery && (
				<ProviderRecoveryAction
					disabled={!canInteract}
					key={`${recovery.taskId}:${recovery.turnSeq}`}
					modelIds={recovery.modelIds}
					onRetry={(providerId, expectedModelId) =>
						runAction(
							() =>
								TaskServiceClient.retryWithProvider(
									RetryWithProviderRequest.create({
										taskId: recovery.taskId,
										turnSeq: recovery.turnSeq,
										providerId,
										expectedModelId,
									}),
								),
							{ provider: providerId, modelId: expectedModelId },
						)
					}
					providers={recovery.providers}
					retryTimes={providerRetryAt}
				/>
			)}
			<div className="flex" style={{ opacity }}>
				{primaryText && primaryAction && (
					<VSCodeButton
						appearance="primary"
						className={secondaryText ? "flex-1 mr-[6px]" : "flex-2"}
						disabled={!canInteract}
						onClick={() => handleActionClick(primaryAction, inputValue, selectedImages, selectedFiles)}>
						{primaryText}
					</VSCodeButton>
				)}
				{secondaryText && secondaryAction && (
					<VSCodeButton
						appearance="secondary"
						className={primaryText ? "flex-1" : "flex-2"}
						disabled={!canInteract}
						onClick={() => handleActionClick(secondaryAction, inputValue, selectedImages, selectedFiles)}>
						{secondaryText}
					</VSCodeButton>
				)}
			</div>
		</div>
	)
}
