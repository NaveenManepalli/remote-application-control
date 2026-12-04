/**
 * Example API spec — DESIGN-NEW skeleton.
 *
 * API specs hit the backend via API_BASE (falling back to the local dev port),
 * so the same spec runs against local, CI, and staging by swapping one env var.
 * `beforeAll` registers a throwaway user and captures its bearer token; every
 * request then attaches it through the `auth()` helper. Unique ids come from
 * `Date.now()` so repeated runs never collide.
 *
 * `items` is a neutral stand-in resource — swap it for a real one per build
 * slice, then freeze the run as a test-vN report (see testing-docs/).
 */
import { test, expect, request, type APIRequestContext } from "@playwright/test";

// API specs hit the backend via API_BASE; default to the local backend dev port.
const API = process.env.API_BASE ?? "http://localhost:%%BACKEND_PORT%%";

let api: APIRequestContext;
let token = "";

/** Attach the captured bearer token as an Authorization header. */
function auth(): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/** A unique-enough id for this run so parallel/repeat runs never collide. */
function uniqueId(): string {
  return `example-${Date.now()}`;
}

test.beforeAll(async () => {
  api = await request.newContext({ baseURL: API });

  // Register a throwaway user for this run and capture its bearer token.
  const email = `user-${Date.now()}@example.local`;
  const res = await api.post("/api/auth/register", {
    data: { email, password: "example-password-123" },
  });
  expect(res.status(), "registration should succeed").toBeLessThan(300);

  const body = await res.json();
  token = body.token ?? body.accessToken ?? "";
  expect(token, "a bearer token should be issued").not.toEqual("");
});

test.afterAll(async () => {
  await api.dispose();
});

test.describe("items API", () => {
  test("POST /api/items creates a resource -> 201", async () => {
    const res = await api.post("/api/items", {
      headers: auth(),
      data: { name: uniqueId() },
    });
    expect(res.status()).toBe(201);

    const body = await res.json();
    expect(body).toHaveProperty("id");
  });

  test("POST /api/items with a missing field -> 400", async () => {
    const res = await api.post("/api/items", {
      headers: auth(),
      data: {}, // `name` intentionally omitted to trigger validation
    });
    expect(res.status()).toBe(400);
  });

  test("GET /api/items/:id returns the resource -> 200", async () => {
    const created = await api.post("/api/items", {
      headers: auth(),
      data: { name: uniqueId() },
    });
    const { id } = await created.json();

    const res = await api.get(`/api/items/${id}`, { headers: auth() });
    expect(res.status()).toBe(200);

    const body = await res.json();
    expect(body.id).toBe(id);
  });

  test("GET /api/items/:id for a missing resource -> 404", async () => {
    const res = await api.get(`/api/items/missing-${Date.now()}`, {
      headers: auth(),
    });
    expect(res.status()).toBe(404);
  });
});
