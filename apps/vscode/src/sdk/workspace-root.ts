import type { StartSessionResult } from "@cline/core"
import { isDirectory } from "@/utils/fs"

export function resolveWorkspaceRootPath(paths: readonly string[] | undefined, noWorkspaceFallback: string): string {
	return paths?.find((workspacePath) => workspacePath.trim().length > 0) ?? noWorkspaceFallback
}

export function sessionWorkspace(start?: StartSessionResult) {
	return {
		cwd: start?.runtimeConfig?.cwd?.trim() || start?.manifest?.cwd?.trim(),
		workspaceRoot: start?.runtimeConfig?.workspaceRoot?.trim() || start?.manifest?.workspace_root?.trim(),
	}
}

/** A transcript can be reopened in a new folder. A workspace checkpoint belongs to its original worktree. */
export async function resolveTaskWorkspace(
	source: { cwd?: string; workspaceRoot?: string },
	getWorkspaceRoot: () => Promise<string>,
	restoreWorkspace = false,
): Promise<{ cwd: string; workspaceRoot?: string }> {
	const cwd = source.cwd?.trim()
	const root = source.workspaceRoot?.trim()
	const validCwd = cwd && (await isDirectory(cwd)) ? cwd : undefined
	if (restoreWorkspace && !validCwd) {
		throw new Error("The original task folder is unavailable. Reopen it before restoring workspace files.")
	}
	const validRoot = root && root !== cwd && (await isDirectory(root)) ? root : undefined
	if (validCwd) {
		return validRoot ? { cwd: validCwd, workspaceRoot: validRoot } : { cwd: validCwd }
	}
	return { cwd: validRoot || (await getWorkspaceRoot()) }
}
