import { afterEach, describe, expect, it, vi } from "vitest";
import { PayghaamClient } from "./client.js";

afterEach(() => vi.unstubAllGlobals());

/** What the agent reads when the API answers with this body. */
async function failure(body: unknown, status = 400): Promise<string> {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status }));
  const client = new PayghaamClient({ apiKey: "ek_mcp_x", baseUrl: "http://api.test" });
  return client.createDraft({}).then(
    () => "",
    (err: Error) => err.message,
  );
}

describe("API failures", () => {
  it("lists every problem from the API's error envelope", async () => {
    const text = await failure({
      error: {
        code: "request.invalid",
        message: "Invalid journey plan",
        requestId: "r1",
        details: [
          { field: "", messages: ["steps[0].kind: must be one of ..."] },
          { field: "plan", messages: ["must be an object"] },
        ],
      },
    });
    expect(text).toBe("Invalid journey plan\n  - steps[0].kind: must be one of ...\n  - plan: must be an object");
  });

  it("still reads the flat shape older releases send", async () => {
    expect(await failure({ message: "Bad plan", errors: ["name: required"] })).toBe("Bad plan\n  - name: required");
  });
});
