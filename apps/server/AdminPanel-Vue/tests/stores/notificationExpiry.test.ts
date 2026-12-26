import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HttpError } from "@/platform/http/errors";
import { useNotificationsStore } from "@/stores/notifications";
import { authApi } from "@/api/auth";

const { getConnection, request } = vi.hoisted(() => ({
  getConnection: vi.fn(),
  request: vi.fn(),
}));
vi.mock("@/api", () => ({ systemApi: { getNotificationsConnection: getConnection } }));
vi.mock("@/platform/http/request", () => ({ executeRequest: request }));
vi.mock("@/utils", () => ({ createLogger: () => ({ error: vi.fn() }) }));
vi.mock("@/utils/logger", () => ({ createLogger: () => ({ warn: vi.fn() }) }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  setActivePinia(createPinia());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([401, 403, 429])("stops notification retries and auth fallback on %i", async status => {
  const error = new HttpError("denied", { status });
  getConnection.mockRejectedValue(error);
  request.mockRejectedValue(error);
  await useNotificationsStore().connect();
  expect(await authApi.checkAuthStatus()).toBe(false);
  await vi.advanceTimersByTimeAsync(900000);
  expect(getConnection).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(1);
});

it("retries a temporary outage and respects disconnect", async () => {
  getConnection.mockRejectedValue(new HttpError("outage", { status: 503 }));
  const store = useNotificationsStore();
  await store.connect();
  await vi.advanceTimersByTimeAsync(2000);
  expect(getConnection).toHaveBeenCalledTimes(2);
  store.disconnect();
  await vi.advanceTimersByTimeAsync(60000);
  expect(getConnection).toHaveBeenCalledTimes(2);
});

it("retains verify-login for servers without check-auth", async () => {
  request.mockRejectedValueOnce(new HttpError("missing", { status: 404 })).mockResolvedValueOnce({});
  expect(await authApi.checkAuthStatus()).toBe(true);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ url: "/admin_api/verify-login" }));
});
