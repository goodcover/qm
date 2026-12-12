import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";

test("a pinned E2B template is not a guarantee of installed sandbox tools", () => {
  const { sandbox } = buildApp(
    testConfig({
      sandboxBackend: "e2b",
      e2bSandbox: { apiKey: "test-e2b-key", templateId: "qm-sandbox:v1.0.0" },
    }),
  );
  assert.deepEqual(sandbox.profile.spec?.tools, ["git", "curl", "jq", "tar", "python3"]);
  assert.equal(sandbox.profile.spec?.notInstalled, undefined);
});
