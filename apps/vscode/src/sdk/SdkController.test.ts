import { describe, expect, it, vi } from "vitest"
import { isClineManagedProvider } from "@/shared/utils/cline"
import { isDirectory } from "@/utils/fs"
import { resolveTaskWorkspace, resolveWorkspaceRootPath } from "./workspace-root"

vi.mock("@/utils/fs", () => ({ isDirectory: vi.fn() }))

describe("resolveTaskWorkspace", () => {
	it("keeps the original checkpoint directory distinct from its workspace root", async () => {
		vi.mocked(isDirectory).mockResolvedValue(true)
		const fallback = vi.fn()
		const workspace = { cwd: "/repo/packages/web", workspaceRoot: "/repo" }
		await expect(resolveTaskWorkspace(workspace, fallback, true)).resolves.toEqual(workspace)
		expect(fallback).not.toHaveBeenCalled()
	})

	it("never redirects a workspace restore when the original folder has disappeared", async () => {
		vi.mocked(isDirectory).mockImplementation(async (path) => path === "/repo")
		const fallback = vi.fn().mockResolvedValue("/other")
		await expect(resolveTaskWorkspace({ cwd: "/gone", workspaceRoot: "/repo" }, fallback, true)).rejects.toThrow(
			"original task folder",
		)
		expect(fallback).not.toHaveBeenCalled()
	})

	it("can reopen messages in the current workspace if both saved folders are missing", async () => {
		vi.mocked(isDirectory).mockResolvedValue(false)
		await expect(resolveTaskWorkspace({ cwd: "/gone", workspaceRoot: "/removed" }, async () => "/current")).resolves.toEqual({
			cwd: "/current",
		})
	})
})

describe("isClineManagedProvider", () => {
	it("treats both Cline account providers as Cline providers", () => {
		expect(isClineManagedProvider("cline")).toBe(true)
		expect(isClineManagedProvider("cline-pass")).toBe(true)
		expect(isClineManagedProvider("anthropic")).toBe(false)
		expect(isClineManagedProvider(undefined)).toBe(false)
	})
})

describe("resolveWorkspaceRootPath", () => {
	it("uses the first non-empty workspace path when available", () => {
		expect(resolveWorkspaceRootPath(["", "/workspace"], "/Users/tester/Desktop")).toBe("/workspace")
	})

	it("falls back to Desktop when no workspace folder is open", () => {
		expect(resolveWorkspaceRootPath([], "/Users/tester/Desktop")).toBe("/Users/tester/Desktop")
	})
})
