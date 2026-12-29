import { test } from "node:test";
import assert from "node:assert/strict";
import { findSecrets } from "../src/secrets.ts";
import { fake } from "./helpers.ts";

const rules = (text: string) => findSecrets(text).map((f) => f.rule);

test("flags literal credentials", () => {
  assert.deepEqual(rules(`token is ${fake.githubToken()}`), ["github_token"]);
  assert.deepEqual(rules(`key ${fake.awsKey()}`), ["aws_access_key"]);
  assert.deepEqual(rules(`ANTHROPIC_API_KEY=${fake.anthropicKey()}`), ["api_key"]);
  assert.deepEqual(rules(fake.privateKey()), ["private_key"]);
  assert.deepEqual(rules(`Authorization: Bearer ${fake.jwt()}`), ["jwt"]);
  assert.deepEqual(rules(`the value was ${fake.highEntropy()}`), ["high_entropy"]);
});

test("flags passwords assigned or embedded in URLs", () => {
  assert.deepEqual(rules("db_password = hunter22x"), ["assignment"]);
  assert.deepEqual(rules('"secret": "s3cr3tValue99"'), ["assignment"]);
  assert.deepEqual(rules("postgres://app:pa55word9@db:5432/x"), ["url_credentials"]);
});

test("allows references to secrets, variables and paths", () => {
  const allowed = [
    "postgres://openbrain_app:${APP_DB_PASSWORD}@db:5432/openbrain",
    "password: $PGPASSWORD",
    "token = GITHUB_TOKEN (stored in Doppler, project garden)",
    "api_key: ~/.config/openbrain/token",
    "secret: /run/secrets/app_db_password",
    "private_key = op://Personal/atlas-ssh/private key",
    "password=<from 1password>",
    "Kubeconfig lives at ~/.kube/k3s.yaml; server https://10.0.0.1:6443",
    "commit 3f9a1c2e8b7d6f5a4c3b2a1908f7e6d5c4b3a291 fixed it",
    "id 0193f5b2-7c4e-7a10-9d3b-2f6c8e1a4b5d",
    "MemoryHigh=8G, MemoryMax=10G in app-magnitude\\x2ddesktop-.scope.d/memory.conf",
    "Uses qwen3.6-35b-a3b:gguf:q2 on an RTX 5070 Ti",
  ];
  for (const text of allowed) assert.deepEqual(rules(text), [], text);
});

test("findings never echo the secret", () => {
  const [finding] = findSecrets(`token ${fake.githubToken()}`);
  assert.ok(finding);
  assert.ok(!finding.preview.includes(fake.githubToken()));
});
