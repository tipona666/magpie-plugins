import { test, expect } from "bun:test";
import { ZenFreePlugin } from "./index.mjs";

test("Zen Free declares keyless multi-account methods and file import without changing bare authorize", async () => {
  const hooks = await ZenFreePlugin({
    client: {
      auth: {
        set: async () => {
          throw Error("unexpected auth write");
        },
      },
    },
  });
  expect(hooks.auth.single).toBeUndefined();
  expect(hooks.auth.methods.length).toBe(6);
  expect(hooks.auth.methods[0].keyless).toBe(true);
  expect(hooks.auth.methods[1].keyless).toBe(true);
  expect(hooks.auth.methods[2].keyless).toBe(true);
  expect(hooks.auth.methods[3].keyless).toBe(true);
  expect(hooks.auth.methods[4].keyless).toBe(true);
  expect(hooks.auth.methods[5].keyless).toBe(true);
  expect(typeof hooks.auth.import).toBe("function");
  expect(await hooks.auth.methods[0].authorize({})).toEqual({ type: "success", key: "public" });
  expect(await hooks.auth.methods[0].authorize({ key: "personal-fixture" })).toEqual({
    type: "success",
    key: "public",
  });
});
