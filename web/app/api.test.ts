import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, addProject } from "./api.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ApiError", () => {
  it("carries the HTTP status and the server's error text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "not a git repository" }, 409)),
    );

    const caught = await addProject({ mode: "existing", path: "/tmp/nope" }).catch(
      (error: unknown) => error,
    );

    expect(caught).toBeInstanceOf(ApiError);
    const error = caught as ApiError;
    expect(error.status).toBe(409);
    expect(error.message).toBe("not a git repository");
  });

  it("reads the optional code field", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "no commits", code: "NO_COMMITS" }, 409)),
    );

    const caught = await addProject({ mode: "existing", path: "/tmp/nope" }).catch(
      (error: unknown) => error,
    );

    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe("NO_COMMITS");
  });

  it("returns the parsed body on success", async () => {
    const project = {
      key: "a1b2c3d4e5f6",
      root: "/tmp/app",
      name: "app",
      branch: "main",
      lastActivityAt: null,
      registered: true,
      active: false,
    };
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(project, 200)));

    const created = await addProject({ mode: "existing", path: "/tmp/app" });
    expect(created.key).toBe("a1b2c3d4e5f6");
  });
});
